export class GetterTracker {
  static EXPORTS_MAX_INVOCATIONS = 1_000_000

  private invocations = new Map<string, number>()
  private excessiveInvocations = new Map<string, GetterTrackerExport>()
  // a new benchmark group starts the counts of `track` again
  private generation = 0

  public createTracker(
    moduleId: string,
    defineExport: (name: string, getter: () => unknown) => void,
  ): (name: string, getter: () => unknown) => void {
    return (name, getter) => {
      const key = `${moduleId}:${name}`
      defineExport(name, () => {
        const count = (this.invocations.get(key) || 0) + 1
        this.invocations.set(key, count)
        if (count > GetterTracker.EXPORTS_MAX_INVOCATIONS && !this.excessiveInvocations.has(key)) {
          this.excessiveInvocations.set(key, { moduleId, exportName: name })
        }
        return getter()
      })
    }
  }

  /**
   * A getter that counts its reads, the module loader defines every export with it.
   */
  public track(
    moduleId: string,
    exportName: string,
    getter: () => unknown,
    reexportOf?: GetterTrackerExport['reexportOf'],
  ): () => unknown {
    let generation = this.generation
    let count = 0
    return () => {
      if (generation !== this.generation) {
        generation = this.generation
        count = 0
      }
      if (++count === GetterTracker.EXPORTS_MAX_INVOCATIONS + 1) {
        this.excessiveInvocations.set(`${moduleId}:${exportName}`, {
          moduleId,
          exportName,
          reexportOf,
        })
      }
      return getter()
    }
  }

  public resetInvocations(): void {
    this.invocations.clear()
    this.excessiveInvocations.clear()
    this.generation++
  }

  public getExcessiveInvocations(): GetterTrackerExport[] {
    return [...this.excessiveInvocations.values()]
  }
}

export interface GetterTrackerExport {
  moduleId: string
  exportName: string
  // the module and the name that a re-export reads, `null` for the namespace of the module
  reexportOf?: { moduleId: string; exportName: string | null }
}
