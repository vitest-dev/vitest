// The tables of oxc (`crates/oxc_ecmascript/src/side_effects/known_globals.rs`),
// rolldown uses them to find the code without side effects.

// a read of these globals does not throw: the list of rolldown, which assumes a browser,
// and the globals of Node.js
const KNOWN_GLOBAL_IDENTIFIERS = new Set(
  `
  AbortController AbortSignal AggregateError AnalyserNode Animation AnimationEffect AnimationEvent
  AnimationPlaybackEvent AnimationTimeline Array ArrayBuffer Attr Audio AudioBuffer
  AudioBufferSourceNode AudioDestinationNode AudioListener AudioNode AudioParam
  AudioProcessingEvent AudioScheduledSourceNode BarProp BeforeUnloadEvent BigInt BiquadFilterNode
  Blob BlobEvent Boolean ByteLengthQueuingStrategy CDATASection CSS CSSAnimation CSSFontFaceRule
  CSSImportRule CSSKeyframeRule CSSKeyframesRule CSSMediaRule CSSNamespaceRule CSSPageRule CSSRule
  CSSRuleList CSSStyleDeclaration CSSStyleRule CSSStyleSheet CSSSupportsRule CSSTransition
  CanvasGradient CanvasPattern CanvasRenderingContext2D ChannelMergerNode ChannelSplitterNode
  CharacterData ClipboardEvent CloseEvent Comment CompositionEvent ConvolverNode
  CountQueuingStrategy Crypto CustomElementRegistry CustomEvent DOMException DOMImplementation
  DOMMatrix DOMMatrixReadOnly DOMParser DOMPoint DOMPointReadOnly DOMQuad DOMRect DOMRectList
  DOMRectReadOnly DOMStringList DOMStringMap DOMTokenList DataTransfer DataTransferItem
  DataTransferItemList DataView Date DelayNode Document DocumentFragment DocumentTimeline
  DocumentType DragEvent DynamicsCompressorNode Element Error ErrorEvent EvalError Event
  EventSource EventTarget File FileList FileReader Float32Array Float64Array FocusEvent FontFace
  FormData Function GainNode Gamepad GamepadButton GamepadEvent Geolocation
  GeolocationPositionError HTMLAllCollection HTMLAnchorElement HTMLAreaElement HTMLAudioElement
  HTMLBRElement HTMLBaseElement HTMLBodyElement HTMLButtonElement HTMLCanvasElement HTMLCollection
  HTMLDListElement HTMLDataElement HTMLDataListElement HTMLDetailsElement HTMLDirectoryElement
  HTMLDivElement HTMLDocument HTMLElement HTMLEmbedElement HTMLFieldSetElement HTMLFontElement
  HTMLFormControlsCollection HTMLFormElement HTMLFrameElement HTMLFrameSetElement HTMLHRElement
  HTMLHeadElement HTMLHeadingElement HTMLHtmlElement HTMLIFrameElement HTMLImageElement
  HTMLInputElement HTMLLIElement HTMLLabelElement HTMLLegendElement HTMLLinkElement HTMLMapElement
  HTMLMarqueeElement HTMLMediaElement HTMLMenuElement HTMLMetaElement HTMLMeterElement
  HTMLModElement HTMLOListElement HTMLObjectElement HTMLOptGroupElement HTMLOptionElement
  HTMLOptionsCollection HTMLOutputElement HTMLParagraphElement HTMLParamElement HTMLPictureElement
  HTMLPreElement HTMLProgressElement HTMLQuoteElement HTMLScriptElement HTMLSelectElement
  HTMLSlotElement HTMLSourceElement HTMLSpanElement HTMLStyleElement HTMLTableCaptionElement
  HTMLTableCellElement HTMLTableColElement HTMLTableElement HTMLTableRowElement
  HTMLTableSectionElement HTMLTemplateElement HTMLTextAreaElement HTMLTimeElement HTMLTitleElement
  HTMLTrackElement HTMLUListElement HTMLUnknownElement HTMLVideoElement HashChangeEvent Headers
  History IDBCursor IDBCursorWithValue IDBDatabase IDBFactory IDBIndex IDBKeyRange IDBObjectStore
  IDBOpenDBRequest IDBRequest IDBTransaction IDBVersionChangeEvent Image ImageData InputEvent
  Int16Array Int32Array Int8Array IntersectionObserver IntersectionObserverEntry Intl JSON
  KeyboardEvent KeyframeEffect Location Map Math MediaCapabilities MediaElementAudioSourceNode
  MediaEncryptedEvent MediaError MediaList MediaQueryList MediaQueryListEvent MediaRecorder
  MediaSource MediaStream MediaStreamAudioDestinationNode MediaStreamAudioSourceNode
  MediaStreamTrack MediaStreamTrackEvent MessageChannel MessageEvent MessagePort MimeType
  MimeTypeArray MouseEvent MutationEvent MutationObserver MutationRecord NamedNodeMap Navigator
  Node NodeFilter NodeIterator NodeList Notification Number Object OfflineAudioCompletionEvent
  Option OscillatorNode PageTransitionEvent Path2D Performance PerformanceEntry PerformanceMark
  PerformanceMeasure PerformanceNavigation PerformanceObserver PerformanceObserverEntryList
  PerformanceResourceTiming PerformanceTiming PeriodicWave Plugin PluginArray PointerEvent
  PopStateEvent ProcessingInstruction ProgressEvent Promise PromiseRejectionEvent Proxy
  RTCCertificate RTCDTMFSender RTCDTMFToneChangeEvent RTCDataChannel RTCDataChannelEvent
  RTCIceCandidate RTCPeerConnection RTCPeerConnectionIceEvent RTCRtpReceiver RTCRtpSender
  RTCRtpTransceiver RTCSessionDescription RTCStatsReport RTCTrackEvent RadioNodeList Range
  RangeError ReadableStream ReferenceError Reflect RegExp Request ResizeObserver
  ResizeObserverEntry Response SVGAElement SVGAngle SVGAnimateElement SVGAnimateMotionElement
  SVGAnimateTransformElement SVGAnimatedAngle SVGAnimatedBoolean SVGAnimatedEnumeration
  SVGAnimatedInteger SVGAnimatedLength SVGAnimatedLengthList SVGAnimatedNumber
  SVGAnimatedNumberList SVGAnimatedPreserveAspectRatio SVGAnimatedRect SVGAnimatedString
  SVGAnimatedTransformList SVGAnimationElement SVGCircleElement SVGClipPathElement
  SVGComponentTransferFunctionElement SVGDefsElement SVGDescElement SVGElement SVGEllipseElement
  SVGFEBlendElement SVGFEColorMatrixElement SVGFEComponentTransferElement SVGFECompositeElement
  SVGFEConvolveMatrixElement SVGFEDiffuseLightingElement SVGFEDisplacementMapElement
  SVGFEDistantLightElement SVGFEDropShadowElement SVGFEFloodElement SVGFEFuncAElement
  SVGFEFuncBElement SVGFEFuncGElement SVGFEFuncRElement SVGFEGaussianBlurElement SVGFEImageElement
  SVGFEMergeElement SVGFEMergeNodeElement SVGFEMorphologyElement SVGFEOffsetElement
  SVGFEPointLightElement SVGFESpecularLightingElement SVGFESpotLightElement SVGFETileElement
  SVGFETurbulenceElement SVGFilterElement SVGForeignObjectElement SVGGElement SVGGeometryElement
  SVGGradientElement SVGGraphicsElement SVGImageElement SVGLength SVGLengthList SVGLineElement
  SVGLinearGradientElement SVGMPathElement SVGMarkerElement SVGMaskElement SVGMatrix
  SVGMetadataElement SVGNumber SVGNumberList SVGPathElement SVGPatternElement SVGPoint
  SVGPointList SVGPolygonElement SVGPolylineElement SVGPreserveAspectRatio
  SVGRadialGradientElement SVGRect SVGRectElement SVGSVGElement SVGScriptElement SVGSetElement
  SVGStopElement SVGStringList SVGStyleElement SVGSwitchElement SVGSymbolElement SVGTSpanElement
  SVGTextContentElement SVGTextElement SVGTextPathElement SVGTextPositioningElement
  SVGTitleElement SVGTransform SVGTransformList SVGUnitTypes SVGUseElement SVGViewElement Screen
  ScriptProcessorNode SecurityPolicyViolationEvent Selection Set ShadowRoot SourceBuffer
  SourceBufferList SpeechSynthesisEvent SpeechSynthesisUtterance StaticRange Storage StorageEvent
  String StyleSheet StyleSheetList Symbol SyntaxError Text TextDecoder TextEncoder TextMetrics
  TextTrack TextTrackCue TextTrackCueList TextTrackList TimeRanges TrackEvent TransitionEvent
  TreeWalker TypeError UIEvent URIError URL URLSearchParams Uint16Array Uint32Array Uint8Array
  Uint8ClampedArray VTTCue ValidityState VisualViewport WaveShaperNode WeakMap WeakSet WebAssembly
  WebGLActiveInfo WebGLBuffer WebGLContextEvent WebGLFramebuffer WebGLProgram WebGLQuery
  WebGLRenderbuffer WebGLRenderingContext WebGLSampler WebGLShader WebGLShaderPrecisionFormat
  WebGLSync WebGLTexture WebGLUniformLocation WebKitCSSMatrix WebSocket WheelEvent Window Worker
  XMLDocument XMLHttpRequest XMLHttpRequestEventTarget XMLHttpRequestUpload XMLSerializer
  XPathEvaluator XPathExpression XPathResult XSLTProcessor alert atob blur btoa
  cancelAnimationFrame captureEvents clearInterval clearTimeout close closed confirm console
  customElements decodeURI decodeURIComponent devicePixelRatio document encodeURI
  encodeURIComponent escape event fetch find focus frameElement frames getComputedStyle
  getSelection globalThis history indexedDB isFinite isNaN isSecureContext length location
  locationbar matchMedia menubar moveBy moveTo name navigator onabort onafterprint onanimationend
  onanimationiteration onanimationstart onbeforeprint onbeforeunload onblur oncanplay
  oncanplaythrough onchange onclick oncontextmenu oncuechange ondblclick ondrag ondragend
  ondragenter ondragleave ondragover ondragstart ondrop ondurationchange onemptied onended onerror
  onfocus ongotpointercapture onhashchange oninput oninvalid onkeydown onkeypress onkeyup
  onlanguagechange onload onloadeddata onloadedmetadata onloadstart onlostpointercapture onmessage
  onmousedown onmouseenter onmouseleave onmousemove onmouseout onmouseover onmouseup onoffline
  ononline onpagehide onpageshow onpause onplay onplaying onpointercancel onpointerdown
  onpointerenter onpointerleave onpointermove onpointerout onpointerover onpointerup onpopstate
  onprogress onratechange onrejectionhandled onreset onresize onscroll onseeked onseeking onselect
  onstalled onstorage onsubmit onsuspend ontimeupdate ontoggle ontransitioncancel ontransitionend
  ontransitionrun ontransitionstart onunhandledrejection onunload onvolumechange onwaiting
  onwebkitanimationend onwebkitanimationiteration onwebkitanimationstart onwebkittransitionend
  onwheel open opener origin outerHeight outerWidth parent parseFloat parseInt performance
  personalbar postMessage print prompt queueMicrotask releaseEvents requestAnimationFrame resizeBy
  resizeTo screen screenLeft screenTop screenX screenY scroll scrollBy scrollTo scrollbars self
  setInterval setTimeout speechSynthesis status statusbar stop toolbar top unescape webkitURL
  window
  Buffer clearImmediate global process setImmediate structuredClone
  `
    .trim()
    .split(/\s+/),
)

const PURE_MATH_METHODS = [
  'abs',
  'acos',
  'acosh',
  'asin',
  'asinh',
  'atan',
  'atan2',
  'atanh',
  'cbrt',
  'ceil',
  'clz32',
  'cos',
  'cosh',
  'exp',
  'expm1',
  'floor',
  'fround',
  'hypot',
  'imul',
  'log',
  'log10',
  'log1p',
  'log2',
  'max',
  'min',
  'pow',
  'random',
  'round',
  'sign',
  'sin',
  'sinh',
  'sqrt',
  'tan',
  'tanh',
  'trunc',
]

// a read of these properties has no getter with side effects
const KNOWN_GLOBAL_PROPERTIES: Record<string, Set<string>> = {
  Math: new Set([
    'E',
    'LN10',
    'LN2',
    'LOG10E',
    'LOG2E',
    'PI',
    'SQRT1_2',
    'SQRT2',
    ...PURE_MATH_METHODS,
  ]),
  Number: new Set([
    'POSITIVE_INFINITY',
    'NEGATIVE_INFINITY',
    'EPSILON',
    'NaN',
    'MAX_VALUE',
    'MIN_VALUE',
    'MAX_SAFE_INTEGER',
    'MIN_SAFE_INTEGER',
  ]),
  console: new Set([
    'assert',
    'clear',
    'count',
    'countReset',
    'debug',
    'dir',
    'dirxml',
    'error',
    'group',
    'groupCollapsed',
    'groupEnd',
    'info',
    'log',
    'table',
    'time',
    'timeEnd',
    'timeLog',
    'trace',
    'warn',
  ]),
  Object: new Set([
    'assign',
    'create',
    'defineProperties',
    'defineProperty',
    'entries',
    'freeze',
    'fromEntries',
    'getOwnPropertyDescriptor',
    'getOwnPropertyDescriptors',
    'getOwnPropertyNames',
    'getOwnPropertySymbols',
    'getPrototypeOf',
    'is',
    'isExtensible',
    'isFrozen',
    'isSealed',
    'keys',
    'preventExtensions',
    'prototype',
    'seal',
    'setPrototypeOf',
    'values',
  ]),
  Reflect: new Set([
    'apply',
    'construct',
    'defineProperty',
    'deleteProperty',
    'get',
    'getOwnPropertyDescriptor',
    'getPrototypeOf',
    'has',
    'isExtensible',
    'ownKeys',
    'preventExtensions',
    'set',
    'setPrototypeOf',
  ]),
  Symbol: new Set([
    'asyncDispose',
    'asyncIterator',
    'dispose',
    'hasInstance',
    'isConcatSpreadable',
    'iterator',
    'match',
    'matchAll',
    'replace',
    'search',
    'species',
    'split',
    'toPrimitive',
    'toStringTag',
    'unscopables',
  ]),
  JSON: new Set(['parse', 'stringify']),
}

const OBJECT_PROTOTYPE_PROPERTIES = new Set([
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  'toString',
  'unwatch',
  'valueOf',
  'watch',
])

// a call of these methods with arguments without side effects has no side effects
const PURE_GLOBAL_METHODS: Record<string, Set<string>> = {
  Array: new Set(['isArray', 'of']),
  ArrayBuffer: new Set(['isView']),
  Date: new Set(['now', 'parse', 'UTC']),
  Math: new Set(PURE_MATH_METHODS),
  Number: new Set(['isFinite', 'isInteger', 'isNaN', 'isSafeInteger', 'parseFloat', 'parseInt']),
  Object: new Set(['is']),
  String: new Set(['fromCharCode']),
  Symbol: new Set(['for']),
}

const ERROR_CONSTRUCTORS = new Set([
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
])

export function isKnownGlobal(name: string): boolean {
  return (
    name === 'undefined' ||
    name === 'NaN' ||
    name === 'Infinity' ||
    KNOWN_GLOBAL_IDENTIFIERS.has(name)
  )
}

export function isKnownGlobalProperty(global: string, property: string): boolean {
  return (
    Object.hasOwn(KNOWN_GLOBAL_PROPERTIES, global) && KNOWN_GLOBAL_PROPERTIES[global].has(property)
  )
}

// `Object.prototype.hasOwnProperty`
export function isKnownObjectPrototypeProperty(property: string): boolean {
  return OBJECT_PROTOTYPE_PROPERTIES.has(property)
}

export function isPureGlobalMethod(global: string, method: string): boolean {
  return Object.hasOwn(PURE_GLOBAL_METHODS, global) && PURE_GLOBAL_METHODS[global].has(method)
}

export function isErrorConstructor(name: string): boolean {
  return ERROR_CONSTRUCTORS.has(name)
}
