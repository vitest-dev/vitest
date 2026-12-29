import type { DefaultTheme } from 'vitepress'
import packageJSON from '../../../package.json' with { type: 'json' }

const version = packageJSON.version

export interface SidebarItemWithVersion extends DefaultTheme.SidebarItem {
  /**
   * The version that added the page. The sidebar shows it as a badge next to the item while the
   * docs have the same major version. A group whose items are all new shows one badge on its title
   * with the earliest version of its items, in place of a badge on each item.
   */
  version?: string
  items?: SidebarItemWithVersion[]
}

export function markNewItems(
  sidebar: Record<string, SidebarItemWithVersion[]>,
): DefaultTheme.SidebarMulti {
  return Object.fromEntries(
    Object.entries(sidebar).map(([path, items]) => [path, items.map((item) => markNewItem(item))]),
  )
}

function markNewItem(
  { version: addedIn, items, ...item }: SidebarItemWithVersion,
  showBadge = true,
): DefaultTheme.SidebarItem {
  const result: DefaultTheme.SidebarItem = { ...item }
  const groupVersion = getGroupVersion(items)
  if (items) {
    result.items = items.map((child) => markNewItem(child, showBadge && !groupVersion))
  }
  const badge = isNewVersion(addedIn) ? addedIn : groupVersion
  const text = item.text
  if (showBadge && text && badge) {
    // the last word and the badge stay on the same line
    const space = text.lastIndexOf(' ') + 1
    result.text = `${text.slice(0, space)}<span class="new-page-nowrap">${text.slice(space)}<span class="VPBadge tip small new-page-badge">${badge}</span></span>`
    // the "Next page" link of the footer shows the text without the badge
    if (item.link) {
      result.docFooterText ??= text
    }
  }
  return result
}

// the earliest version of the items, if all of them are new
function getGroupVersion(items: SidebarItemWithVersion[] | undefined): string | undefined {
  if (!items?.length) {
    return
  }
  const versions = items.map((item) =>
    isNewVersion(item.version) ? item.version : getGroupVersion(item.items),
  )
  const known = versions.filter((value): value is string => value !== undefined)
  if (known.length === versions.length) {
    return known.sort(compareVersions)[0]
  }
}

function isNewVersion(addedIn: string | undefined): addedIn is string {
  return addedIn !== undefined && getParts(addedIn)[0] === getParts(version)[0]
}

function compareVersions(a: string, b: string): number {
  const left = getParts(a)
  const right = getParts(b)
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
}

function getParts(value: string): number[] {
  return value.split('.').map((part) => Number.parseInt(part, 10) || 0)
}
