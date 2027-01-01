export interface BrowserUI {
  setCurrentFileId: (fileId: string) => void
  setIframeViewport: (width: number, height: number) => Promise<void>
  setIframeRunning?: (running: boolean) => void
  setIframeTest?: (attempt?: { testId: string; retry: number; repeats: number }) => void
}
