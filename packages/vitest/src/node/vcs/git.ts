import type { Output } from 'tinyexec'
import type { VCSProvider, VCSProviderOptions } from './vcs'
import { dirname, resolve } from 'pathe'
import { NonZeroExitError, x } from 'tinyexec'
import { GitCommandError, GitNotFoundError } from '../errors'

const addedOrDeleted = ['--no-renames', '--diff-filter=AD']

export class GitVCSProvider implements VCSProvider {
  private root!: string

  private async resolveFilesWithGitCommand(args: string[]): Promise<string[]> {
    let result: Output

    try {
      result = await x('git', args, { nodeOptions: { cwd: this.root }, throwOnError: true })
    } catch (error) {
      if (error instanceof NonZeroExitError) {
        throw new GitCommandError(args, error.output?.stderr.trim() || error.message)
      }
      throw error
    }

    return result.stdout
      .split('\0')
      .filter((s) => s !== '')
      .map((changedPath) => resolve(this.root, changedPath))
  }

  async findChangedFiles(options: VCSProviderOptions): Promise<string[]> {
    const root = this.root || (await this.getRoot(options.root))
    if (!root) {
      throw new GitNotFoundError()
    }

    this.root = root

    const changedSince = options.changedSince
    if (typeof changedSince === 'string') {
      const [committed, local] = await Promise.all([
        this.getFilesSince(changedSince),
        this.getLocalFiles(),
      ])
      const added = await this.getFilesSince(changedSince, addedOrDeleted)
      return [...committed, ...this.getDirectories(added), ...local]
    }
    return this.getLocalFiles()
  }

  private async getLocalFiles() {
    const [staged, stagedAdded, modified, added, untracked] = await Promise.all([
      this.getStagedFiles(),
      this.getStagedFiles(addedOrDeleted),
      this.getUnstagedFiles('--modified'),
      this.resolveFilesWithGitCommand(['diff', '--name-only', '-z', ...addedOrDeleted]),
      this.getUnstagedFiles('--other'),
    ])
    return [
      ...staged,
      ...modified,
      ...untracked,
      ...this.getDirectories([...stagedAdded, ...added, ...untracked]),
    ]
  }

  // the file can be the only one in its directory, so the parent directories can also change
  private getDirectories(files: string[]): Set<string> {
    const directories = new Set<string>()
    for (const file of files) {
      let directory = dirname(file)
      while (!directories.has(directory)) {
        directories.add(directory)
        if (directory === this.root || directory === dirname(directory)) {
          break
        }
        directory = dirname(directory)
      }
    }
    return directories
  }

  private getFilesSince(hash: string, options: string[] = []) {
    return this.resolveFilesWithGitCommand([
      'diff',
      '--name-only',
      '-z',
      ...options,
      `${hash}...HEAD`,
    ])
  }

  private getStagedFiles(options: string[] = []) {
    return this.resolveFilesWithGitCommand(['diff', '--cached', '--name-only', '-z', ...options])
  }

  private getUnstagedFiles(type: '--other' | '--modified') {
    return this.resolveFilesWithGitCommand(['ls-files', '-z', type, '--exclude-standard'])
  }

  async getRoot(cwd: string): Promise<string | null> {
    const args = ['rev-parse', '--show-cdup']

    try {
      const result = await x('git', args, { nodeOptions: { cwd }, throwOnError: true })

      return resolve(cwd, result.stdout.trim())
    } catch {
      return null
    }
  }
}
