// Creates and frees extra Node.js Environments in the current isolate and
// event loop. Each Environment is restored from the process's startup
// snapshot (CreateEnvironment() with an empty context). Uses only the public
// embedder API in node.h, so it needs a build per Node.js ABI version.

#include <node.h>
#include <uv.h>
#include <v8.h>

#ifndef _WIN32
#include <signal.h>
#include <sys/wait.h>
#endif

#include <algorithm>
#include <cerrno>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace {

using v8::Array;
using v8::Context;
using v8::FunctionCallbackInfo;
using v8::Isolate;
using v8::Local;
using v8::Object;
using v8::String;
using v8::Value;

std::vector<node::Environment*> envs;

node::Environment* GetEnv(const FunctionCallbackInfo<Value>& args) {
  uint32_t id = args[0].As<v8::Uint32>()->Value();
  if (id >= envs.size() || envs[id] == nullptr) return nullptr;
  return envs[id];
}

std::vector<std::string> ToStrings(Isolate* isolate, Local<Value> value) {
  std::vector<std::string> result;
  if (!value->IsArray()) return result;
  Local<Context> context = isolate->GetCurrentContext();
  Local<Array> array = value.As<Array>();
  for (uint32_t i = 0; i < array->Length(); i++) {
    Local<Value> item;
    if (!array->Get(context, i).ToLocal(&item)) continue;
    String::Utf8Value str(isolate, item);
    result.emplace_back(*str, str.length());
  }
  return result;
}

// create(flags, args, execArgs) -> id
void Create(const FunctionCallbackInfo<Value>& args) {
  Isolate* isolate = args.GetIsolate();
  Local<Context> host_context = isolate->GetCurrentContext();
  node::Environment* host = node::GetCurrentEnvironment(host_context);
  node::IsolateData* isolate_data = node::GetEnvironmentIsolateData(host);
  auto flags = static_cast<node::EnvironmentFlags::Flags>(
      args[0].As<v8::Uint32>()->Value());
  // Thread id 0, as in a fork (worker_threads.threadId). Node.js uses the id
  // only for the names of diagnostic files and in the inspector.
  node::Environment* env = node::CreateEnvironment(isolate_data,
                                                   Local<Context>(),
                                                   ToStrings(isolate, args[1]),
                                                   ToStrings(isolate, args[2]),
                                                   flags,
                                                   node::ThreadId{0});
  if (env == nullptr) {
    isolate->ThrowError(
        String::NewFromUtf8Literal(isolate, "CreateEnvironment failed"));
    return;
  }
  // Let the host read and write the new Environment's global object.
  node::GetMainContext(env)->SetSecurityToken(host_context->GetSecurityToken());
  envs.push_back(env);
  args.GetReturnValue().Set(static_cast<uint32_t>(envs.size() - 1));
}

void EnterLater(Isolate* isolate, node::Environment* env);

// load(id, source) -> boolean: runs pre-execution and an embedder main script.
// Returns false if they throw.
void Load(const FunctionCallbackInfo<Value>& args) {
  node::Environment* env = GetEnv(args);
  if (env == nullptr) return;
  Isolate* isolate = args.GetIsolate();
  String::Utf8Value source(isolate, args[1]);
  bool loaded;
  {
    // LoadEnvironment() checks that the current context belongs to `env`.
    Context::Scope context_scope(node::GetMainContext(env));
    // A --require module runs in pre-execution and can throw. Without this
    // TryCatch, the error is lost.
    v8::TryCatch try_catch(isolate);
    loaded =
        !node::LoadEnvironment(env, std::string_view(*source, source.length()))
             .IsEmpty();
    // Handle the error as an uncaught exception of the Environment, as in a
    // fork. Node.js prints the error and exits the process with code 1,
    // unless an 'uncaughtException' listener handles the error.
    if (try_catch.HasCaught() && !try_catch.HasTerminated()) {
      node::FatalException(isolate, try_catch);
    }
  }
  EnterLater(isolate, env);
  args.GetReturnValue().Set(loaded);
}

// call(id, fn, arg): calls fn(arg) inside a callback scope of the
// Environment, so its nextTick and microtask queues run afterwards.
void Call(const FunctionCallbackInfo<Value>& args) {
  node::Environment* env = GetEnv(args);
  if (env == nullptr) return;
  Isolate* isolate = args.GetIsolate();
  Local<Context> context = node::GetMainContext(env);
  Context::Scope context_scope(context);
  Local<Value> value;
  {
    Local<Object> resource = Object::New(isolate);
    node::CallbackScope callback_scope(env, resource, {0, 0});
    Local<Value> argv[] = {args[2]};
    if (!args[1]
             .As<v8::Function>()
             ->Call(context, v8::Undefined(isolate), 1, argv)
             .ToLocal(&value)) {
      return;
    }
  }
  args.GetReturnValue().Set(value);
}

void Global(const FunctionCallbackInfo<Value>& args) {
  node::Environment* env = GetEnv(args);
  if (env == nullptr) return;
  args.GetReturnValue().Set(node::GetMainContext(env)->Global());
}

// The contexts of freed Environments, until the GC collects them. Never
// deleted: at a normal exit, Node.js disposes the isolate before C++ destroys
// global objects, and a v8::Global must not be destroyed after its isolate is
// disposed.
struct FreedContext {
  v8::Global<Context> context;
  // The number of young-generation GCs before the Environment was freed.
  uint64_t young_gcs_at_free;
};
std::vector<FreedContext>& freed_contexts = *new std::vector<FreedContext>();

// The number of young-generation GCs so far. See OnGCEpilogue().
uint64_t young_gc_count = 0;

// A young-generation GC can find dead objects only in the young generation.
// An object moves to the old generation when it survives its second
// young-generation GC. So if no JavaScript runs in a context after its
// Environment is freed, the context has no young objects after two more
// young-generation GCs. Check one more GC than that, in case V8 could not
// move an object.
//
// This does not cover two cases. If code of a later file adds a target to a
// registry of a freed file (the pool gives a file no way to get objects of an
// earlier file, but a native addon could), the GC can find the target dead
// after these GCs. And the list has only the main context of each
// Environment, not the contexts that the file made with node:vm.
constexpr uint64_t kYoungGCsWithYoungObjects = 3;

// Tells V8 that the context goes away, as a browser does for a page. V8 then
// drops the maps that it keeps alive for the context (without this, a normal
// full GC does not collect the context) and the pending FinalizationRegistry
// callbacks of the context. Such a callback would run in a freed Environment
// and abort the process.
void DisposeContext(Isolate* isolate, Local<Context> context) {
  Context::Scope context_scope(context);
  isolate->ContextDisposedNotification(v8::ContextDependants::kSomeDependants);
}

// Drops the queued FinalizationRegistry callbacks of the freed contexts that
// the GC did not collect yet. If only_young is true, it drops only the
// callbacks of the contexts that can still have objects in the young
// generation.
void DisposeFreedContexts(Isolate* isolate, bool only_young) {
  v8::HandleScope handle_scope(isolate);
  std::erase_if(freed_contexts,
                [](const FreedContext& c) { return c.context.IsEmpty(); });
  for (const FreedContext& freed : freed_contexts) {
    if (only_young &&
        young_gc_count - freed.young_gcs_at_free > kYoungGCsWithYoungObjects) {
      continue;
    }
    DisposeContext(isolate, freed.context.Get(isolate));
  }
}

// A freed context lives until a full GC collects it, and so do its
// FinalizationRegistries. A GC before that can find dead objects of the
// context and queue the callbacks of its registries. V8 runs these callbacks
// in a task, with the freed context as the current context, and Node.js
// finds no Environment for that context. If a callback calls into Node.js,
// the process crashes with SIGSEGV. For example, the registry of
// AbortSignal.timeout() calls clearTimeout(), which calls into Node.js if an
// async_hooks destroy hook is enabled (node:test enables one). So drop the
// queued callbacks after the GC, before the task runs.
//
// Each drop also flushes the queues of the concurrent optimizing compilers,
// and posts a task that can start another young-generation GC (see
// Isolate::ContextDisposedNotification()). So after a young-generation GC,
// drop only the callbacks of the contexts that can have young objects. This
// also ends the chain of GCs that the tasks start.
void OnGCEpilogue(Isolate* isolate,
                  v8::GCType type,
                  v8::GCCallbackFlags,
                  void*) {
  const bool young = type != v8::kGCTypeMarkSweepCompact;
  if (young) young_gc_count++;
  if (!freed_contexts.empty()) DisposeFreedContexts(isolate, young);
}

// Call this only outside uv_run() (see Deferred below).
void FreeNow(Isolate* isolate, node::Environment* env) {
  // FreeEnvironment() below can run queued tasks, such as these callbacks.
  // Drop them first.
  DisposeFreedContexts(isolate, false);
  {
    v8::HandleScope handle_scope(isolate);
    Local<Context> context = node::GetMainContext(env);
    DisposeContext(isolate, context);
    freed_contexts.push_back(
        {v8::Global<Context>(isolate, context), young_gc_count});
    freed_contexts.back().context.SetWeak();
  }
  node::FreeEnvironment(env);
}

#ifndef _WIN32
// The PIDs of the child processes that the loop still waits for.
std::vector<int> RunningChildren(uv_loop_t* loop) {
  std::vector<int> pids;
  uv_walk(
      loop,
      [](uv_handle_t* handle, void* arg) {
        if (handle->type != UV_PROCESS || !uv_is_active(handle)) return;
        int pid = reinterpret_cast<uv_process_t*>(handle)->pid;
        if (pid > 0) static_cast<std::vector<int>*>(arg)->push_back(pid);
      },
      &pids);
  return pids;
}

// FreeEnvironment() closes the handles of the child processes of the
// Environment, and libuv calls waitpid() only for open handles. So a child
// that exits later would stay a zombie of the host. Reaps the children of
// these closed handles that exited, and returns true if one still runs. The
// pool then stops the host, and init reaps the child, as with forks.
bool ReapClosedChildren(const std::vector<int>& before, uv_loop_t* loop) {
  std::vector<int> after = RunningChildren(loop);
  bool running = false;
  for (int pid : before) {
    if (std::find(after.begin(), after.end(), pid) != after.end()) continue;
    int r;
    do {
      r = waitpid(pid, nullptr, WNOHANG);
    } while (r == -1 && errno == EINTR);
    if (r == 0) running = true;
  }
  return running;
}
#endif

// keepSigchldHandler(): when the loop starts to watch a child process, libuv
// replaces the SIGCHLD handler without saving the old one. When the last child
// process ends, it sets SIG_DFL. So an addon that installs a SIGCHLD handler
// once per process, as tokio does, gets no SIGCHLD after a later test file
// starts a child process. A watcher that stays active keeps the handler of
// libuv, and the handler of such an addon calls it. Only the host calls this,
// because the main process of Vitest also loads the addon. Does nothing if the
// platform is not Linux, or if a SIGCHLD handler is already installed, for
// example by a --require module.
void KeepSigchldHandler(
    [[maybe_unused]] const FunctionCallbackInfo<Value>& args) {
#ifdef __linux__
  static bool started = false;
  struct sigaction current;
  if (started || sigaction(SIGCHLD, nullptr, &current) != 0 ||
      current.sa_handler != SIG_DFL)
    return;
  started = true;
  // Never closed: the loop keeps a pointer to it.
  static uv_signal_t watcher;
  uv_signal_init(node::GetCurrentEventLoop(args.GetIsolate()), &watcher);
  uv_signal_start(&watcher, [](uv_signal_t*, int) {}, SIGCHLD);
  uv_unref(reinterpret_cast<uv_handle_t*>(&watcher));
#endif
}

struct PendingFree {
  node::Environment* env;
  v8::Global<v8::Function> done;
};

// FreeEnvironment() runs the event loop: CleanupHandles() calls uv_run() until
// the handles and requests of the Environment are done. The host asks for a
// free in an event loop callback, and libuv does not allow uv_run() in a
// callback of the same loop. The outer uv_run() can hold a batch of callbacks
// that it took off the loop, for example thread pool completions, or on
// Windows all completions. The inner uv_run() does not see that batch, so
// CleanupHandles() can wait forever.
//
// So free() only queues the Environment. The Environment is freed after
// uv_run() returns:
// 1. A one-shot uv_check callback calls uv_stop() and posts a foreground task.
//    Node.js runs posted tasks from a uv_async_t callback, so only in the poll
//    phase. After the check phase, uv_run() does not poll again, so the task
//    does not run in this uv_run().
// 2. uv_run() returns at the end of this loop iteration. Node.js then runs the
//    task from DrainTasks(), before it calls uv_run() again
//    (SpinEventLoopInternal() in src/api/embed_helpers.cc).
// 3. The task frees the queued Environments and calls their done callbacks.
//
// The same uv_check callback also enters the context of the last loaded
// Environment, and the task exits it before the free. Node.js expects that, in
// a callback of the event loop, the current context belongs to the
// Environment of the callback, because a process has one Environment per
// loop. Here the host's context would be current. Then some Node.js code
// aborts the process (the read of a Blob from fs.openAsBlob(), or
// napi_make_callback() of an addon), and a V8 platform task runs the nextTick
// queue of the host, not of the test file. Callbacks of the host itself then
// run with the context of the test file, so the host uses only callbacks in
// which Node.js enters the host's context, such as IPC, timers, and
// setImmediate().
//
// Context::Enter() and Exit() must be last in, first out. OnCheck() and the
// task call them with only the host's context and the entered context below.
// So the event loop of the host must not end while a context is entered. The
// host exits with process.exit() or a signal.
struct Deferred {
  uv_loop_t* loop;
  std::shared_ptr<v8::TaskRunner> runner;
  // The handles are never closed. They keep the loop alive only until
  // OnCheck() runs.
  uv_idle_t idle;
  uv_check_t check;
  std::vector<PendingFree> queue;
  bool draining = false;
  node::Environment* entered = nullptr;
  node::Environment* to_enter = nullptr;
};

// One per process. Never deleted: the loop keeps pointers to its handles.
Deferred* deferred = nullptr;

Deferred* GetDeferred(Isolate* isolate) {
  if (deferred != nullptr) return deferred;
  deferred = new Deferred();
  deferred->loop = node::GetCurrentEventLoop(isolate);
  node::Environment* host =
      node::GetCurrentEnvironment(isolate->GetCurrentContext());
  deferred->runner =
      node::GetMultiIsolatePlatform(host)->GetForegroundTaskRunner(isolate);
  uv_idle_init(deferred->loop, &deferred->idle);
  uv_check_init(deferred->loop, &deferred->check);
  // Scavenges and mark-compact GCs can queue FinalizationRegistry callbacks.
  // Minor mark-sweep GCs (--minor-ms) do not in Node.js 26, but the callback
  // also counts them as young-generation GCs, in case a later V8 does.
  isolate->AddGCEpilogueCallback(
      OnGCEpilogue,
      nullptr,
      static_cast<v8::GCType>(v8::kGCTypeScavenge | v8::kGCTypeMinorMarkSweep |
                              v8::kGCTypeMarkSweepCompact));
  return deferred;
}

class FreeTask : public v8::Task {
 public:
  void Run() override;
};

void OnCheck(uv_check_t*) {
  Deferred* d = deferred;
  // A uv_run() inside FreeEnvironment(): the context of the Environment that
  // is being freed is entered above. Wait for the outer uv_run().
  if (d->draining) return;
  uv_idle_stop(&d->idle);
  uv_check_stop(&d->check);
  if (d->to_enter != nullptr) {
    v8::HandleScope scope(Isolate::GetCurrent());
    // The pool loads an Environment only after the one before is freed. If
    // not, the one before would stay alive without its context entered.
    if (d->entered != nullptr) node::GetMainContext(d->entered)->Exit();
    node::GetMainContext(d->to_enter)->Enter();
    d->entered = std::exchange(d->to_enter, nullptr);
  }
  if (d->queue.empty()) return;
  uv_stop(d->loop);
  d->runner->PostTask(std::make_unique<FreeTask>());
}

// The idle handle keeps the poll phase from blocking. So if this runs after
// the check phase, the next check phase comes without a wait for I/O. Both
// calls do nothing if the handle is already active.
void Arm(Deferred* d) {
  uv_idle_start(&d->idle, [](uv_idle_t*) {});
  uv_check_start(&d->check, OnCheck);
}

void EnterLater(Isolate* isolate, node::Environment* env) {
  Deferred* d = GetDeferred(isolate);
  d->to_enter = env;
  Arm(d);
}

void FreeTask::Run() {
  Deferred* d = deferred;
  // FreeEnvironment() runs uv_run(), which can run another FreeTask. The loop
  // below also frees the Environments that are queued in the meantime.
  if (d->draining) return;
  Isolate* isolate = Isolate::GetCurrent();
  // Node.js runs this task in a callback scope of the Environment of the
  // current context, and uses that Environment after the task. So exit the
  // context here, and free in a new task. DrainTasks() runs that task before
  // it returns, with the host's context.
  if (d->entered != nullptr) {
    v8::HandleScope scope(isolate);
    node::GetMainContext(d->entered)->Exit();
    d->entered = nullptr;
    d->runner->PostTask(std::make_unique<FreeTask>());
    return;
  }
  d->draining = true;
  while (!d->queue.empty()) {
    PendingFree pending = std::move(d->queue.front());
    d->queue.erase(d->queue.begin());
    bool running = false;
#ifdef _WIN32
    FreeNow(isolate, pending.env);
#else
    std::vector<int> children = RunningChildren(d->loop);
    FreeNow(isolate, pending.env);
    running = ReapClosedChildren(children, d->loop);
#endif
    v8::HandleScope scope(isolate);
    Local<v8::Function> done = pending.done.Get(isolate);
    Local<Value> argv[] = {v8::Boolean::New(isolate, running)};
    // An exception in done() is an uncaught exception of the host.
    (void)node::MakeCallback(isolate,
                             done->GetCreationContextChecked(isolate)->Global(),
                             done,
                             1,
                             argv,
                             {0, 0});
  }
  d->draining = false;
}

// free(id, done): queues the Environment, frees it after uv_run() returns (see
// Deferred), and then calls done(running). running is true if a child process
// of the Environment still runs. Does nothing for an id that is not live.
void Free(const FunctionCallbackInfo<Value>& args) {
  node::Environment* env = GetEnv(args);
  if (env == nullptr) return;
  Isolate* isolate = args.GetIsolate();
  if (!args[1]->IsFunction()) {
    isolate->ThrowError(
        String::NewFromUtf8Literal(isolate, "free() needs a done callback"));
    return;
  }
  Deferred* d = GetDeferred(isolate);
  envs[args[0].As<v8::Uint32>()->Value()] = nullptr;
  if (d->to_enter == env) d->to_enter = nullptr;
  // The Environment can still run callbacks until it is freed. A fork can
  // also run callbacks until it exits. Do not call node::Stop() here to block
  // them: with node::Stop(), a stress test that freed many Environments in a
  // row crashed in V8's concurrent marking. The cause is not known.
  d->queue.push_back(
      {env, v8::Global<v8::Function>(isolate, args[1].As<v8::Function>())});
  // FreeTask::Run() also frees the Environments that are queued while it runs.
  if (d->draining) return;
  Arm(d);
}

// Module sources cached by the host. Every cached source stays outside the V8
// heap so that module sources do not fill the V8 heap (#11, #93). All
// Environments in the child process share one v8::String instance per module.
// V8 calls Dispose() (delete this) when the GC collects the string or when
// Node.js disposes the isolate.
class OneByteSource final : public String::ExternalOneByteStringResource {
 public:
  explicit OneByteSource(std::string&& data) : data_(std::move(data)) {}
  const char* data() const override { return data_.data(); }
  size_t length() const override { return data_.size(); }

 private:
  std::string data_;
};

class TwoByteSource final : public String::ExternalStringResource {
 public:
  explicit TwoByteSource(std::u16string&& data) : data_(std::move(data)) {}
  const uint16_t* data() const override {
    static_assert(sizeof(char16_t) == sizeof(uint16_t));
    return reinterpret_cast<const uint16_t*>(data_.data());
  }
  size_t length() const override { return data_.size(); }

 private:
  std::u16string data_;
};

void SetExternalOneByte(const FunctionCallbackInfo<Value>& args,
                        std::string&& data) {
  Isolate* isolate = args.GetIsolate();
  if (data.empty()) {
    args.GetReturnValue().Set(String::Empty(isolate));
    return;
  }
  if (data.capacity() - data.size() > data.size() / 8 &&
      data.capacity() - data.size() > 4096) {
    data.shrink_to_fit();
  }
  auto* res = new OneByteSource(std::move(data));
  Local<String> ext;
  if (String::NewExternalOneByte(isolate, res).ToLocal(&ext)) {
    args.GetReturnValue().Set(ext);
  } else {
    delete res;
  }
}

void SetExternalTwoByte(const FunctionCallbackInfo<Value>& args,
                        std::u16string&& data) {
  Isolate* isolate = args.GetIsolate();
  if (data.empty()) {
    args.GetReturnValue().Set(String::Empty(isolate));
    return;
  }
  if (data.capacity() - data.size() > data.size() / 8 &&
      data.capacity() - data.size() > 4096) {
    data.shrink_to_fit();
  }
  auto* res = new TwoByteSource(std::move(data));
  Local<String> ext;
  if (String::NewExternalTwoByte(isolate, res).ToLocal(&ext)) {
    args.GetReturnValue().Set(ext);
  } else {
    delete res;
  }
}

size_t AsciiPrefixLength(const uint8_t* bytes, size_t len) {
  size_t i = 0;
  for (; i + sizeof(uint64_t) <= len; i += sizeof(uint64_t)) {
    uint64_t word;
    std::memcpy(&word, bytes + i, sizeof(uint64_t));
    if ((word & 0x8080808080808080ULL) != 0) break;
  }
  for (; i < len && (bytes[i] & 0x80) == 0; i++) {
  }
  return i;
}

// externalString(source) -> string | undefined: puts a module source into an
// external V8 string outside the V8 heap. Decodes a UTF-8 buffer or view in
// the same way as TextDecoder, copies an on-heap string, returns an external
// string unchanged, and returns undefined for any other value.
void ExternalString(const FunctionCallbackInfo<Value>& args) {
  Isolate* isolate = args.GetIsolate();
  Local<Value> val = args[0];
  if (val->IsString()) {
    Local<String> str = val.As<String>();
    const int str_len = str->Length();
    if (str_len == 0) {
      args.GetReturnValue().Set(String::Empty(isolate));
      return;
    }
    if (str->IsExternal() || str->IsExternalOneByte()) {
      args.GetReturnValue().Set(str);
      return;
    }
    if (str->ContainsOnlyOneByte()) {
      std::string data(static_cast<size_t>(str_len), '\0');
      str->WriteOneByteV2(isolate,
                          0,
                          static_cast<uint32_t>(str_len),
                          reinterpret_cast<uint8_t*>(data.data()));
      SetExternalOneByte(args, std::move(data));
    } else {
      std::u16string data(static_cast<size_t>(str_len), u'\0');
      str->WriteV2(isolate,
                   0,
                   static_cast<uint32_t>(str_len),
                   reinterpret_cast<uint16_t*>(data.data()));
      SetExternalTwoByte(args, std::move(data));
    }
    return;
  }
  size_t offset = 0;
  size_t len = 0;
  std::shared_ptr<v8::BackingStore> store;
  if (val->IsArrayBufferView()) {
    Local<v8::ArrayBufferView> view = val.As<v8::ArrayBufferView>();
    offset = view->ByteOffset();
    len = view->ByteLength();
    if (len == 0) {
      args.GetReturnValue().Set(String::Empty(isolate));
      return;
    }
    store = view->Buffer()->GetBackingStore();
  } else if (val->IsArrayBuffer()) {
    Local<v8::ArrayBuffer> ab = val.As<v8::ArrayBuffer>();
    len = ab->ByteLength();
    if (len == 0) {
      args.GetReturnValue().Set(String::Empty(isolate));
      return;
    }
    store = ab->GetBackingStore();
  } else if (val->IsSharedArrayBuffer()) {
    Local<v8::SharedArrayBuffer> sab = val.As<v8::SharedArrayBuffer>();
    len = sab->ByteLength();
    if (len == 0) {
      args.GetReturnValue().Set(String::Empty(isolate));
      return;
    }
    store = sab->GetBackingStore();
  } else {
    return;
  }
  if (!store) return;
  const size_t store_len = store->ByteLength();
  if (offset > store_len || len > store_len - offset) return;
  if (len > static_cast<size_t>(String::kMaxLength) + 3) return;
  const auto* base = static_cast<const uint8_t*>(store->Data());
  if (base == nullptr) return;
  const uint8_t* ptr = base + offset;

  // Another thread can write to a SharedArrayBuffer during decoding. Copy the
  // bytes first so that every step reads one immutable buffer.
  std::string shared_copy;
  if (store->IsShared()) {
    shared_copy.resize(len);
    std::memcpy(shared_copy.data(), ptr, len);
    ptr = reinterpret_cast<const uint8_t*>(shared_copy.data());
  }

  // Strip at most one leading UTF-8 BOM, matching TextDecoder.
  bool stripped_bom = false;
  if (len >= 3 && ptr[0] == 0xef && ptr[1] == 0xbb && ptr[2] == 0xbf) {
    ptr += 3;
    len -= 3;
    stripped_bom = true;
  }
  if (len == 0) {
    args.GetReturnValue().Set(String::Empty(isolate));
    return;
  }
  if (len > static_cast<size_t>(String::kMaxLength)) return;

  size_t i = AsciiPrefixLength(ptr, len);
  if (i == len) {
    if (store->IsShared() && !stripped_bom) {
      SetExternalOneByte(args, std::move(shared_copy));
    } else {
      SetExternalOneByte(args,
                         std::string(reinterpret_cast<const char*>(ptr), len));
    }
    return;
  }

  // Code points U+0080..U+00FF are 2-byte UTF-8 sequences that start with 0xC2
  // or 0xC3. Keep building a one-byte Latin-1 string until a byte requires
  // UTF-16 (a code point above U+00FF or an invalid sequence, which becomes
  // U+FFFD).
  std::string latin1;
  if ((ptr[i] & 0xFE) == 0xC2 && i + 1 < len && (ptr[i + 1] & 0xC0) == 0x80) {
    latin1.reserve(len);
    latin1.append(reinterpret_cast<const char*>(ptr), i);
    while (i < len) {
      const size_t ascii = AsciiPrefixLength(ptr + i, len - i);
      if (ascii > 0) {
        latin1.append(reinterpret_cast<const char*>(ptr + i), ascii);
        i += ascii;
        if (i == len) break;
      }
      if ((ptr[i] & 0xFE) == 0xC2 && i + 1 < len &&
          (ptr[i + 1] & 0xC0) == 0x80) {
        const uint8_t ch =
            static_cast<uint8_t>((ptr[i] << 6) | (ptr[i + 1] & 0x3F));
        latin1.push_back(static_cast<char>(ch));
        i += 2;
      } else {
        break;
      }
    }
    if (i == len) {
      SetExternalOneByte(args, std::move(latin1));
      return;
    }
  }

  // Decode the rest as UTF-16 with the WHATWG UTF-8 state machine. Every output
  // UTF-16 code unit consumes at least one input byte (a surrogate pair emits
  // two code units from four bytes), so prefix_len + (len - i) is an upper
  // bound on the UTF-16 length.
  std::u16string two_byte;
  size_t out_pos = 0;
  if (!latin1.empty()) {
    const size_t prefix_len = latin1.size();
    two_byte.resize(prefix_len + (len - i));
    const auto* src = reinterpret_cast<const uint8_t*>(latin1.data());
    char16_t* dst = two_byte.data();
    for (size_t k = 0; k < prefix_len; k++) dst[k] = src[k];
    out_pos = prefix_len;
    std::string().swap(latin1);
  } else {
    two_byte.resize(len);
    char16_t* dst = two_byte.data();
    for (size_t k = 0; k < i; k++) dst[k] = ptr[k];
    out_pos = i;
  }

  char16_t* out = two_byte.data();
  uint32_t cp = 0;
  int needed = 0;
  int seen = 0;
  uint8_t lower = 0x80;
  uint8_t upper = 0xBF;
  while (i < len) {
    if (needed == 0) {
      const size_t ascii = AsciiPrefixLength(ptr + i, len - i);
      if (ascii > 0) {
        for (size_t k = 0; k < ascii; k++) out[out_pos + k] = ptr[i + k];
        out_pos += ascii;
        i += ascii;
        if (i == len) break;
      }
      const uint8_t b = ptr[i++];
      if (b >= 0xC2 && b <= 0xDF) {
        needed = 1;
        cp = b & 0x1F;
      } else if (b >= 0xE0 && b <= 0xEF) {
        if (b == 0xE0)
          lower = 0xA0;
        else if (b == 0xED)
          upper = 0x9F;
        needed = 2;
        cp = b & 0x0F;
      } else if (b >= 0xF0 && b <= 0xF4) {
        if (b == 0xF0)
          lower = 0x90;
        else if (b == 0xF4)
          upper = 0x8F;
        needed = 3;
        cp = b & 0x07;
      } else {
        out[out_pos++] = 0xFFFD;
      }
      continue;
    }

    const uint8_t b = ptr[i];
    if (b < lower || b > upper) {
      cp = 0;
      needed = 0;
      seen = 0;
      lower = 0x80;
      upper = 0xBF;
      out[out_pos++] = 0xFFFD;
      continue;
    }

    i++;
    lower = 0x80;
    upper = 0xBF;
    cp = (cp << 6) | (b & 0x3F);
    if (++seen == needed) {
      if (cp <= 0xFFFF) {
        out[out_pos++] = static_cast<char16_t>(cp);
      } else {
        cp -= 0x10000;
        out[out_pos++] = static_cast<char16_t>(0xD800 + (cp >> 10));
        out[out_pos++] = static_cast<char16_t>(0xDC00 + (cp & 0x3FF));
      }
      cp = 0;
      needed = 0;
      seen = 0;
    }
  }
  if (needed != 0) {
    out[out_pos++] = 0xFFFD;
  }
  two_byte.resize(out_pos);
  SetExternalTwoByte(args, std::move(two_byte));
}

}  // namespace

NODE_MODULE_INIT(/* exports, module, context */) {
  NODE_SET_METHOD(exports, "create", Create);
  NODE_SET_METHOD(exports, "load", Load);
  NODE_SET_METHOD(exports, "call", Call);
  NODE_SET_METHOD(exports, "global", Global);
  NODE_SET_METHOD(exports, "free", Free);
  NODE_SET_METHOD(exports, "keepSigchldHandler", KeepSigchldHandler);
  NODE_SET_METHOD(exports, "externalString", ExternalString);
}
