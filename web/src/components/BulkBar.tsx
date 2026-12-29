import {
  childrenOf,
  createBackup,
  type Item,
  itemToLine,
  type Note,
  orderAtEnd,
  orderBetween,
  serialize,
  type VaultMeta,
} from '@aicialnote/core'
import { Check, ChevronDown, Copy, Download, FolderInput, FolderMinus, Minus, Tag, Trash2, X } from 'lucide-react'
import { Popover } from 'radix-ui'
import { useMemo, useState } from 'react'
import { useNoteTree, useVault } from '../data/vault'
import { useI18n } from '../i18n'
import { downloadText, fileDate } from '../lib/download'
import { cn, copyText } from '../lib/utils'
import { StatusDot } from './icons'
import { markGone } from './notes/gone'
import { useUndo } from './UndoRedo'
import { Button, IconButton } from './ui/button'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from './ui/menu'
import { toast } from './ui/toast'

/**
 * What can be done to the IDs selected in a list. Every change is one undo step (`actions.batch`), so one Ctrl+Z or
 * the toast's "Undo" puts all of them back.
 */
export function BulkBar(props: { items: Item[]; all: Item[]; meta: VaultMeta; onClear: () => void }) {
  const { t } = useI18n()
  const { actions } = useVault()
  const tree = useNoteTree()
  const undo = useUndo()
  const { items } = props
  const n = items.length

  /** Toast with an "Undo" for the batch just written. */
  const done = (message: string) => {
    const stepId = actions.history.lastId()
    toast(message, { action: { label: t('common.undo'), onClick: () => void undo.undoStep(stepId) } })
  }

  const setStatus = async (status: VaultMeta['statuses'][number]) => {
    await actions.batch(async (a) => {
      for (const item of items) await a.updateItem(item.id, (d) => void (d.status = status.id))
    })
    done(t('bulk.statusDone', { n, status: status.label }))
  }

  const setTag = async (tag: string, on: boolean) => {
    await actions.batch(async (a) => {
      for (const item of items)
        await a.updateItem(item.id, (d) => {
          d.tags = on ? (d.tags.includes(tag) ? d.tags : [...d.tags, tag]) : d.tags.filter((x) => x !== tag)
        })
    })
    done(t(on ? 'bulk.tagAdded' : 'bulk.tagRemoved', { n, tag }))
  }

  const moveTo = async (target: { id: string; path: string } | null) => {
    if (!tree) return
    let order = target ? orderAtEnd(tree, target.id) : ''
    await actions.batch(async (a) => {
      for (const item of items) {
        if (target) {
          await a.placeItem(item.id, { parentId: target.id, order })
          order = orderBetween(order, null)
        } else await a.placeItem(item.id, null)
      }
    })
    done(target ? t('bulk.moved', { n, place: target.path }) : t('bulk.unfiled', { n }))
  }

  const copy = async () => {
    if (await copyText(items.map(itemToLine).join('\n'))) toast(t('bulk.copied', { n }))
  }

  const exportFile = () => {
    const name = `AicialNote-${n}-IDs-${fileDate()}.json`
    downloadText(name, serialize(createBackup({ meta: props.meta, items, notes: [] })), 'application/json')
    toast(t('data.export.done', { name }))
  }

  const remove = async () => {
    markGone(items.map((i) => i.id))
    await actions.batch(async (a) => {
      for (const item of items) await a.deleteItem(item.id)
    })
    props.onClear()
    done(t('bulk.deleted', { n }))
  }

  /** Sections and account lists, as "Notebook / Section / List". */
  const places = useMemo(() => {
    if (!tree) return []
    const out: Array<{ id: string; path: string; list: boolean }> = []
    const title = (note: Note) => note.title || t(note.kind === 'section' ? 'nb.untitledSection' : 'nb.untitledList')
    for (const nb of childrenOf(tree, null)) {
      for (const sec of childrenOf(tree, nb.id).filter((x) => x.kind === 'section')) {
        const path = `${nb.title || t('nb.untitledNotebook')} / ${title(sec)}`
        out.push({ id: sec.id, path, list: false })
        for (const list of childrenOf(tree, sec.id).filter((x) => x.kind === 'accountList'))
          out.push({ id: list.id, path: `${path} / ${title(list)}`, list: true })
      }
    }
    return out
  }, [tree, t])

  return (
    <div
      data-bulk-bar
      className="absolute bottom-5 left-1/2 z-20 flex -translate-x-1/2 items-center gap-0.5 rounded-xl bg-surface py-1.5 pr-1.5 pl-3.5 shadow-pop"
    >
      <span className="mr-2 text-sm font-medium whitespace-nowrap tnum">{t('bulk.selected', { n })}</span>

      <Menu>
        <MenuTrigger asChild>
          <Button variant="ghost" size="sm">
            {t('bulk.status')}
            <ChevronDown className="text-fg-3" />
          </Button>
        </MenuTrigger>
        <MenuContent align="center" side="top">
          {props.meta.statuses.map((s) => (
            <MenuItem
              key={s.id}
              icon={<StatusDot color={s.color} className="mx-1" />}
              onSelect={() => void setStatus(s)}
            >
              {s.label}
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>

      <TagPicker items={items} all={props.all} onSet={(tag, on) => void setTag(tag, on)} />

      <Menu>
        <MenuTrigger asChild>
          <Button variant="ghost" size="sm">
            {t('bulk.move')}
            <ChevronDown className="text-fg-3" />
          </Button>
        </MenuTrigger>
        <MenuContent align="center" side="top" className="max-h-[360px] max-w-[420px] overflow-y-auto">
          {places.length === 0 && <MenuLabel>{t('bulk.noPlaces')}</MenuLabel>}
          {places.map((p) => (
            <MenuItem key={p.id} icon={<FolderInput />} onSelect={() => void moveTo(p)}>
              <span className={cn('truncate', p.list && 'text-fg')}>{p.path}</span>
            </MenuItem>
          ))}
          <MenuSeparator />
          <MenuItem icon={<FolderMinus />} onSelect={() => void moveTo(null)}>
            {t('bulk.unfile')}
          </MenuItem>
        </MenuContent>
      </Menu>

      <Button variant="ghost" size="sm" onClick={() => void copy()}>
        <Copy />
        {t('bulk.copy')}
      </Button>
      <Button variant="ghost" size="sm" onClick={exportFile}>
        <Download />
        {t('bulk.export')}
      </Button>
      <Button variant="danger" size="sm" onClick={() => void remove()} data-bulk-delete>
        <Trash2 />
        {t('bulk.delete')}
      </Button>
      <span className="mx-1 h-4 w-px bg-line" />
      <IconButton label={t('bulk.clear')} shortcut="Esc" onClick={props.onClear}>
        <X />
      </IconButton>
    </div>
  )
}

/** Adds a tag to every selected ID, or takes one off all of them. A tag some of them have shows a dash. */
function TagPicker(props: { items: Item[]; all: Item[]; onSet: (tag: string, on: boolean) => void }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  const tags = useMemo(() => {
    const count = new Map<string, number>()
    for (const item of props.all) for (const tag of item.tags) count.set(tag, (count.get(tag) ?? 0) + 1)
    return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([tag]) => tag)
  }, [props.all])
  const have = (tag: string) => props.items.filter((i) => i.tags.includes(tag)).length

  const add = () => {
    const tag = value.trim()
    if (!tag) return
    props.onSet(tag, true)
    setValue('')
    setOpen(false)
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button variant="ghost" size="sm">
          <Tag />
          {t('bulk.tags')}
          <ChevronDown className="text-fg-3" />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          sideOffset={8}
          className="animate-pop z-50 w-[260px] rounded-lg bg-surface p-1.5 shadow-pop"
        >
          <input
            // biome-ignore lint/a11y/noAutofocus: the popover opens to type a tag
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter') {
                e.preventDefault()
                add()
              }
            }}
            placeholder={t('bulk.tagPlaceholder')}
            className="mb-1 h-8 w-full rounded-md border border-line bg-bg px-2 text-sm outline-none focus:border-accent"
          />
          <div className="max-h-[240px] overflow-y-auto">
            {tags.map((tag) => {
              const k = have(tag)
              const all = k === props.items.length
              return (
                <button
                  key={tag}
                  type="button"
                  onClick={() => {
                    props.onSet(tag, !all)
                    setOpen(false)
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-hover"
                >
                  <span className="flex size-4 items-center justify-center text-accent [&>svg]:size-3.5">
                    {all ? <Check /> : k > 0 ? <Minus /> : null}
                  </span>
                  <span className="truncate">{tag}</span>
                </button>
              )
            })}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
