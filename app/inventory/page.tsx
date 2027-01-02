'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabaseClient'
import { StaffHeader, homeHref } from '../components/StaffHeader'
import { useBusinessName } from '../components/useBusinessName'
import { TimeClock } from '@/app/components/TimeClock'
import { StaffMotion } from '../components/StaffMotion'
import styles from './inventory.module.css'
import { BarcodeScanner, findByCode } from './BarcodeScanner'
import { adminDelete } from '@/lib/adminDelete'
import { friendlyError } from '@/lib/friendlyError';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Category = 'cable' | 'connector' | 'network_device' | 'router_onu' | 'network_switch' | 'tool' | 'accessory' | 'other'
type Unit = 'pc' | 'm' | 'roll' | 'box' | 'set' | 'pack'
type MovementType = 'stock_in' | 'installation_use' | 'return' | 'stock_out' | 'adjustment' | 'damaged'

type Item = {
  id: string
  tenant_id: string
  sku: string | null
  barcode: string | null
  name: string
  category: Category
  unit: Unit
  quantity_on_hand: number
  reorder_level: number
  unit_cost: number | null
  location: string | null
  notes: string | null
  is_active: boolean
}

type Movement = {
  id: string
  item_id: string
  movement_type: MovementType
  quantity_change: number
  client_id: string | null
  reference: string | null
  notes: string | null
  created_by_email: string | null
  created_by_name: string | null
  job_type: JobType | null
  install_location: string | null
  receiver_photo_path: string | null
  receipt_photo_path: string | null
  stock_photo_path: string | null
  expected_quantity: number | null
  created_at: string
  voided_at: string | null
}

type JobType = 'new_installation' | 'repair' | 'replacement' | 'upgrade' | 'other'

type Kit = {
  id: string
  name: string
  job_type: JobType
  description: string | null
  is_active: boolean
  inventory_kit_items: { id: string; item_id: string; quantity: number }[]
}

const JOB_TYPES: { value: JobType; label: string }[] = [
  { value: 'new_installation', label: 'New installation' },
  { value: 'repair', label: 'Repair' },
  { value: 'replacement', label: 'Replacement' },
  { value: 'upgrade', label: 'Upgrade' },
  { value: 'other', label: 'Other' },
]
const jobLabel = (v: string | null) => JOB_TYPES.find((j) => j.value === v)?.label ?? ''

type ClientRow = {
  id: string
  customer_name: string | null
  tenant_id: string | null
}

type Modal =
  | { kind: 'item'; item: Item | null; barcode?: string }
  | { kind: 'move'; item: Item | null; type: MovementType }
  | { kind: 'kits' }
  | { kind: 'bulk' }
  | { kind: 'photos'; move: Movement }
  | { kind: 'serials'; item: Item }
  | null

const CATEGORIES: { value: Category; label: string; icon: string }[] = [
  { value: 'cable', label: 'Cable & wire', icon: '🔌' },
  { value: 'connector', label: 'Connectors', icon: '🔗' },
  { value: 'network_device', label: 'Network devices', icon: '📡' },
  { value: 'router_onu', label: 'Router / ONU', icon: '📶' },
  { value: 'network_switch', label: 'Network switches', icon: '🔀' },
  { value: 'tool', label: 'Tools', icon: '🛠️' },
  { value: 'accessory', label: 'Accessories', icon: '📎' },
  { value: 'other', label: 'Other', icon: '📦' },
]

// Routers/ONUs and switches are tracked one unit at a time by serial number.
const SERIAL_CATEGORIES: string[] = ['router_onu', 'network_switch']
const isSerialCategory = (value: string) => SERIAL_CATEGORIES.includes(value)

// Letters and numbers only; labels often carry a prefix like "SN:".
function cleanSerial(raw: string) {
  const value = raw.trim().replace(/^(s\/?n|serial( number)?)\s*[:#-]?\s*/i, '')
  return value.replace(/\s+/g, '').toUpperCase().slice(0, 64)
}

const UNITS: { value: Unit; label: string }[] = [
  { value: 'pc', label: 'pieces' },
  { value: 'm', label: 'meters' },
  { value: 'roll', label: 'rolls' },
  { value: 'box', label: 'boxes' },
  { value: 'set', label: 'sets' },
  { value: 'pack', label: 'packs' },
]

const MOVEMENT_LABEL: Record<MovementType, { label: string; icon: string; tone: string }> = {
  stock_in: { label: 'Stock received', icon: '📥', tone: 'good' },
  installation_use: { label: 'Used on installation', icon: '🔧', tone: 'warn' },
  return: { label: 'Returned to stock', icon: '↩️', tone: 'good' },
  stock_out: { label: 'Stock removed', icon: '📤', tone: 'bad' },
  adjustment: { label: 'Count adjustment', icon: '⚖️', tone: 'warn' },
  damaged: { label: 'Damaged (written off)', icon: '💥', tone: 'bad' },
}

const ADMIN_MOVES: MovementType[] = ['stock_in', 'installation_use', 'return', 'damaged', 'stock_out', 'adjustment']
const TECH_MOVES: MovementType[] = ['installation_use', 'return']
// Stockman (warehouse): receive, release, returns and damaged; no adjustments (DB enforces too).
const STOCK_MOVES: MovementType[] = ['stock_in', 'stock_out', 'return', 'damaged']

const categoryInfo = (value: string) =>
  CATEGORIES.find((c) => c.value === value) ?? CATEGORIES[CATEGORIES.length - 1]

const unitLabel = (value: string) => UNITS.find((u) => u.value === value)?.label ?? value

const UNIT_ONE: Record<string, string> = { pc: 'piece', m: 'meter', roll: 'roll', box: 'box', set: 'set', pack: 'pack' }
const unitOne = (value: string) => UNIT_ONE[value] ?? value

const num = (value: unknown) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

const fmtQty = (value: number) =>
  value.toLocaleString(undefined, { maximumFractionDigits: 2 })

const money = (value: number) =>
  value.toLocaleString(undefined, { style: 'currency', currency: 'PHP', maximumFractionDigits: 0 })

// A unit cost that looks like a typo: 10x or more away from the old cost, or opening
// stock worth ₱100,000+. Returns the warning to show, or null when it looks fine.
function costCheck(oldCost: number | null, newCost: number | null, unit: string, openingQty: number): string | null {
  if (newCost == null || newCost <= 0) return null
  const per = unit.toLowerCase()
  const money = (v: number) => v.toLocaleString(undefined, { style: 'currency', currency: 'PHP', maximumFractionDigits: 2 })
  if (oldCost != null && oldCost > 0 && (newCost >= oldCost * 10 || newCost <= oldCost / 10)) {
    return `The cost changes from ${money(oldCost)} to ${money(newCost)} per ${per}. Check that it is the cost of one ${per}.`
  }
  if (openingQty > 0 && newCost * openingQty >= 100000) {
    return `${fmtQty(openingQty)} × ${money(newCost)} = ${money(newCost * openingQty)} of stock. Check that the cost is for one ${per}.`
  }
  return null
}

function stockState(item: Item): { label: string; tone: 'good' | 'warn' | 'bad'; pct: number } {
  const qty = num(item.quantity_on_hand)
  const reorder = num(item.reorder_level)
  if (qty <= 0) return { label: 'Out of stock', tone: 'bad', pct: 0 }
  if (reorder > 0 && qty <= reorder) {
    return { label: 'Low stock', tone: 'warn', pct: Math.max(8, Math.min(100, (qty / (reorder * 2)) * 100)) }
  }
  const pct = reorder > 0 ? Math.min(100, (qty / (reorder * 2)) * 100) : 100
  return { label: 'In stock', tone: 'good', pct: Math.max(pct, 55) }
}

const toneVar = (tone: string) =>
  tone === 'bad' ? 'var(--bad)' : tone === 'warn' ? 'var(--warn)' : 'var(--good)'

function timeAgo(iso: string) {
  const diff = Date.now() - new Date(iso).getTime()
  const minutes = Math.round(diff / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

// The tables come from supabase/migrations/20261006120000_inventory_system.sql.
// If it has not been run yet, say so plainly instead of showing a raw error.
function isMissingTable(message: string) {
  return /inventory_(items|movements)/.test(message) && /(does not exist|schema cache|not find)/i.test(message)
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function InventoryPage() {
  const router = useRouter()
  const businessName = useBusinessName() || 'PKC BIZOFT'
  const supabase = useMemo(() => createClient(), [])

  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [needsMigration, setNeedsMigration] = useState(false)
  const [notice, setNotice] = useState('')

  const [email, setEmail] = useState('')
  // isAdmin = can manage the catalog (admin or inventory staff); isStockman = warehouse only.
  const [isAdmin, setIsAdmin] = useState(false)
  const [isStockman, setIsStockman] = useState(false)
  const [isTenantAdmin, setIsTenantAdmin] = useState(false)
  const [staffRoles, setStaffRoles] = useState<string[]>([])
  const [tenantId, setTenantId] = useState('')

  const [items, setItems] = useState<Item[]>([])
  const [movements, setMovements] = useState<Movement[]>([])
  const [clients, setClients] = useState<ClientRow[]>([])
  const [kits, setKits] = useState<Kit[]>([])

  const [search, setSearch] = useState('')
  const [category, setCategory] = useState<'all' | Category>('all')
  const [lowOnly, setLowOnly] = useState(false)
  const [location, setLocation] = useState('all')
  const [scanning, setScanning] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const [modal, setModal] = useState<Modal>(null)

  const load = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true)
      else setLoading(true)
      setError('')

      try {
        const {
          data: { session },
        } = await supabase.auth.getSession()

        if (!session) {
          router.replace('/login')
          return
        }

        setEmail(session.user.email || '')

        const { data: memberships, error: membershipError } = await supabase
          .from('tenant_users')
          .select('tenant_id, role')
          .eq('user_id', session.user.id)

        if (membershipError) throw new Error(`Unable to load tenant access: ${membershipError.message}`)

        // Only admin, inventory staff and stockmen may use this page (enforced by RLS too).
        const allowed = (memberships || []).filter((m) => m.role === 'admin' || m.role === 'inventory' || m.role === 'stockman')
        const tenantIds = Array.from(
          new Set(allowed.map((m) => m.tenant_id).filter((id): id is string => Boolean(id))),
        )

        if (tenantIds.length === 0) {
          // Not an inventory role: back to the page they start on.
          router.replace(homeHref((memberships || []).map((m) => String(m.role))))
          return
        }

        const manager = allowed.some((m) => m.role === 'admin' || m.role === 'inventory')
        setIsAdmin(manager)
        setIsStockman(!manager)
        setIsTenantAdmin(allowed.some((m) => m.role === 'admin'))
        setStaffRoles(allowed.map((m) => m.role))
        setTenantId(allowed.find((m) => m.role === 'admin')?.tenant_id || tenantIds[0])

        const [itemsRes, movesRes, clientsRes, kitsRes] = await Promise.all([
          supabase.from('inventory_items').select('*').in('tenant_id', tenantIds).order('name'),
          supabase
            .from('inventory_movements')
            .select('*')
            .in('tenant_id', tenantIds)
            .order('created_at', { ascending: false })
            .limit(400),
          supabase
            .from('clients')
            .select('id, customer_name, tenant_id')
            .in('tenant_id', tenantIds)
            .order('customer_name'),
          supabase
            .from('inventory_kits')
            .select('id, name, job_type, description, is_active, inventory_kit_items(id, item_id, quantity)')
            .order('name'),
        ])

        const firstError = itemsRes.error || movesRes.error
        if (firstError) {
          if (isMissingTable(firstError.message)) {
            setNeedsMigration(true)
            return
          }
          throw new Error(firstError.message)
        }

        setNeedsMigration(false)
        setItems((itemsRes.data || []) as Item[])
        setMovements((movesRes.data || []) as Movement[])
        setClients((clientsRes.data || []) as ClientRow[])
        setKits((kitsRes.data || []) as Kit[])
      } catch (err) {
        setError(err instanceof Error ? friendlyError(err) : 'Something went wrong loading the inventory.')
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [router, supabase],
  )

  useEffect(() => {
    // Initial fetch on mount; load() only sets state after awaiting the network.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load()
  }, [load])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 4000)
    return () => clearTimeout(timer)
  }, [notice])

  const itemById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items])
  const clientById = useMemo(() => new Map(clients.map((c) => [c.id, c])), [clients])

  const activeItems = useMemo(() => items.filter((item) => item.is_active), [items])

  const locations = useMemo(
    () =>
      Array.from(new Set(items.map((item) => item.location?.trim()).filter((l): l is string => Boolean(l)))).sort(
        (a, b) => a.localeCompare(b),
      ),
    [items],
  )

  const lowItems = useMemo(() => activeItems.filter((item) => stockState(item).tone !== 'good'), [activeItems])

  function handleScan(code: string) {
    setScanning(false)
    const found = findByCode(items, code)
    if (found) {
      setSearch(code)
      setNotice(`Found ${found.name}.`)
    } else if (isAdmin) {
      setModal({ kind: 'item', item: null, barcode: code })
    } else {
      setError(`No item has the barcode ${code}.`)
    }
  }

  const stats = useMemo(() => {
    let low = 0
    let out = 0
    let value = 0
    for (const item of activeItems) {
      const state = stockState(item)
      if (state.tone === 'bad') out += 1
      else if (state.tone === 'warn') low += 1
      value += num(item.quantity_on_hand) * num(item.unit_cost)
    }
    return { total: activeItems.length, low, out, value }
  }, [activeItems])

  const visibleItems = useMemo(() => {
    const term = search.trim().toLowerCase()
    return items.filter((item) => {
      if (!showArchived && !item.is_active) return false
      if (showArchived && item.is_active) return false
      if (category !== 'all' && item.category !== category) return false
      if (lowOnly && stockState(item).tone === 'good') return false
      if (location !== 'all' && (item.location?.trim() || '') !== location) return false
      if (!term) return true
      return [item.name, item.sku, item.barcode, item.location].some((field) =>
        String(field || '').toLowerCase().includes(term),
      )
    })
  }, [items, search, category, lowOnly, location, showArchived])

  function exportCsv() {
    const header = ['SKU', 'Barcode', 'Name', 'Category', 'Unit', 'On hand', 'Reorder level', ...(isAdmin ? ['Unit cost'] : []), 'Location']
    const rows = visibleItems.map((item) => [
      item.sku || '',
      item.barcode || '',
      item.name,
      categoryInfo(item.category).label,
      item.unit,
      item.quantity_on_hand,
      item.reorder_level,
      ...(isAdmin ? [item.unit_cost ?? ''] : []),
      item.location || '',
    ])
    const csv = [header, ...rows]
      .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
      .join('\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `inventory-${new Date().toISOString().slice(0, 10)}.csv`
    link.click()
    URL.revokeObjectURL(url)
  }

  async function setArchived(item: Item, archived: boolean) {
    // Removing needs the admin password (server); restoring stays a plain admin action.
    if (archived) {
      const done = await adminDelete({
        kind: 'item',
        id: item.id,
        title: `Remove ${item.name}?`,
        message: 'It disappears from stock lists. Its history is kept, and an admin can restore it under Removed.',
        confirmLabel: 'Remove',
      })
      if (!done) return
      setNotice(`${item.name} removed (history kept).`)
      load(true)
      return
    }
    const { error: updateError } = await supabase
      .from('inventory_items')
      .update({ is_active: !archived })
      .eq('id', item.id)
    if (updateError) {
      setError(friendlyError(updateError))
      return
    }
    setNotice(`${item.name} ${archived ? 'removed (history kept)' : 'restored'}.`)
    load(true)
  }

  // A receipt entered by mistake: it stays in the history but leaves the stock and the money report.
  async function cancelReceipt(move: Movement, name: string) {
    const qty = fmtQty(num(move.quantity_change))
    const done = await adminDelete({
      kind: 'receipt',
      id: move.id,
      title: `Cancel this receipt of ${name}?`,
      message: `Use this only when the stock was entered by mistake. ${qty} leaves the stock and is no longer counted in Stock bought. The record stays in the history, marked as cancelled.`,
      confirmLabel: 'Cancel receipt',
    })
    if (!done) return
    setNotice(`Receipt of ${qty} ${name} cancelled.`)
    load(true)
  }

  const allowedMoves = isAdmin ? ADMIN_MOVES : isStockman ? STOCK_MOVES : TECH_MOVES

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <main className={styles.page}>
      <StaffHeader current="inventory" roles={staffRoles} />
      <StaffMotion
        targets={[`.${styles.stat}`, `.${styles.panel}`, `.${styles.feedRow}`]}
        lift={[`.${styles.stat}`]}
      />

      <div className={styles.content}>
        <TimeClock />
        <div className={styles.pageHeader}>
          <div>
            <div className={styles.eyebrow}>
              <span className={styles.liveDot} />
              {businessName.toUpperCase()} / INVENTORY
            </div>
            <h1 className={styles.title}>Stock list</h1>
            <p className={styles.subtitle}>
              Track installation materials — cable, connectors, devices and tools — from the moment they arrive to the
              customer site they are used on.
            </p>
          </div>

          <div className={styles.headerActions}>
            <button type="button" className={styles.btn} onClick={() => load(true)} disabled={refreshing || loading}>
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
            {!needsMigration && (
              <>
                <button type="button" className={styles.btn} onClick={exportCsv} disabled={visibleItems.length === 0}>
                  Export CSV
                </button>
                <button type="button" className={styles.btn} onClick={() => setModal({ kind: 'kits' })}>
                  Recommended kits
                </button>
                <button
                  type="button"
                  className={styles.btn}
                  onClick={() => setModal({ kind: 'move', item: null, type: isAdmin || isStockman ? 'stock_in' : 'installation_use' })}
                  disabled={activeItems.length === 0}
                >
                  {isAdmin || isStockman ? 'Record movement' : 'Log materials used'}
                </button>
                {isAdmin && (
                  <button type="button" className={styles.btn} onClick={() => setModal({ kind: 'bulk' })}>
                    Bulk add or restock
                  </button>
                )}
                {isAdmin && (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    onClick={() => setModal({ kind: 'item', item: null })}
                  >
                    + Add item
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {notice && (
          <div className={`${styles.banner} ${styles.bannerOk}`} role="status">
            ✓ {notice}
          </div>
        )}

        {error && (
          <div className={styles.banner} role="alert">
            ⚠ <span>{error}</span>
          </div>
        )}

        {isTenantAdmin && !loading && !needsMigration && lowItems.length > 0 && (
          <div className={styles.banner} role="alert">
            ⚠
            <span>
              {lowItems.length} item{lowItems.length === 1 ? ' is' : 's are'} at or below the reorder level:{' '}
              {lowItems
                .slice(0, 4)
                .map((item) => `${item.name} (${fmtQty(num(item.quantity_on_hand))})`)
                .join(', ')}
              {lowItems.length > 4 ? ` and ${lowItems.length - 4} more` : ''}.{' '}
              <button type="button" className={`${styles.btn} ${styles.btnSmall}`} onClick={() => setLowOnly(true)}>
                Show them
              </button>
            </span>
          </div>
        )}

        {needsMigration && (
          <div className={styles.banner} role="alert">
            ⚠
            <span>
              Inventory is not set up for this business yet. Please contact BIZOFT support to turn it on.
            </span>
          </div>
        )}

        {!needsMigration && (
          <>
            <section className={styles.stats} aria-label="Inventory summary">
              <Stat label="Items tracked" value={loading ? '—' : String(stats.total)} hint="active items" delay={0} />
              <Stat
                label="Low stock"
                value={loading ? '—' : String(stats.low)}
                hint="at or below reorder level"
                tone="var(--warn)"
                delay={70}
              />
              <Stat
                label="Out of stock"
                value={loading ? '—' : String(stats.out)}
                hint="needs restocking"
                tone="var(--bad)"
                delay={140}
              />
              {isAdmin && <Stat
                label="Stock value"
                value={loading ? '—' : money(stats.value)}
                hint="on hand × unit cost"
                tone="var(--good)"
                delay={210}
              />}
            </section>

            <div className={styles.toolbar}>
              <div className={styles.search}>
                <input
                  className={styles.input}
                  type="search"
                  placeholder="Search name, SKU, barcode or location…"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    // A USB scanner types the code then Enter.
                    if (event.key === 'Enter' && search.trim()) handleScan(search.trim())
                  }}
                  aria-label="Search inventory"
                />
              </div>
              <button type="button" className={styles.btn} onClick={() => setScanning(true)}>
                Scan barcode
              </button>
              <select
                className={styles.select}
                value={location}
                onChange={(event) => setLocation(event.target.value)}
                aria-label="Filter by location"
              >
                <option value="all">All locations</option>
                {locations.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
              <select
                className={styles.select}
                value={category}
                onChange={(event) => setCategory(event.target.value as 'all' | Category)}
                aria-label="Filter by category"
              >
                <option value="all">All categories</option>
                {CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className={`${styles.chip} ${lowOnly ? styles.chipOn : ''}`}
                onClick={() => setLowOnly((value) => !value)}
                aria-pressed={lowOnly}
              >
                Low stock only
              </button>
              {isAdmin && (
                <button
                  type="button"
                  className={`${styles.chip} ${showArchived ? styles.chipOn : ''}`}
                  onClick={() => setShowArchived((value) => !value)}
                  aria-pressed={showArchived}
                >
                  Removed items
                </button>
              )}
            </div>

            <div className={styles.layout}>
              {/* ---------------- items ---------------- */}
              <section className={styles.panel} aria-label="Inventory items">
                <div className={styles.panelHead}>
                  <h2 className={styles.panelTitle}>{showArchived ? 'Removed items' : 'Stock on hand'}</h2>
                  <span className={styles.panelMeta}>
                    {visibleItems.length} {visibleItems.length === 1 ? 'item' : 'items'}
                  </span>
                </div>

                {loading ? (
                  <>
                    <div className={`${styles.skeleton} skeleton`} />
                    <div className={`${styles.skeleton} skeleton`} />
                    <div className={`${styles.skeleton} skeleton`} />
                  </>
                ) : visibleItems.length === 0 ? (
                  <div className={styles.empty}>
                    <div className={styles.emptyIcon}>📦</div>
                    <strong>{items.length === 0 ? 'No inventory yet' : 'Nothing matches those filters'}</strong>
                    {items.length === 0
                      ? isAdmin
                        ? 'Add your first item — for example, drop cable or RJ45 connectors — then receive stock.'
                        : 'An administrator has not added any items yet.'
                      : 'Try clearing the search or filters.'}
                  </div>
                ) : (
                  <div className={styles.tableWrap}>
                    <table className={styles.table}>
                      <thead>
                        <tr>
                          <th>Item</th>
                          <th>Category</th>
                          <th>On hand</th>
                          <th>Status</th>
                          <th aria-label="Actions" />
                        </tr>
                      </thead>
                      <tbody>
                        {visibleItems.map((item) => {
                          const state = stockState(item)
                          const cat = categoryInfo(item.category)
                          return (
                            <tr key={item.id}>
                              <td>
                                <div className={styles.itemName}>{item.name}</div>
                                <div className={styles.itemSub}>
                                  {[item.sku, item.barcode, item.location].filter(Boolean).join(' · ') || '—'}
                                </div>
                              </td>
                              <td>
                                <span className={styles.badge}>
                                  {cat.icon} {cat.label}
                                </span>
                              </td>
                              <td>
                                <span className={styles.qty}>{fmtQty(num(item.quantity_on_hand))}</span>
                                <span className={styles.qtyUnit}>{unitLabel(item.unit)}</span>
                                <div className={styles.meter} aria-hidden="true">
                                  <div
                                    className={styles.meterFill}
                                    style={{ width: `${state.pct}%`, ['--tone' as string]: toneVar(state.tone) }}
                                  />
                                </div>
                              </td>
                              <td>
                                <span className={`${styles.badge} ${styles[state.tone]}`}>{state.label}</span>
                                {num(item.reorder_level) > 0 && (
                                  <div className={styles.itemSub}>reorder at {fmtQty(num(item.reorder_level))}</div>
                                )}
                              </td>
                              <td>
                                <div className={styles.actions}>
                                  {item.is_active ? (
                                    <>
                                      {isAdmin && (
                                        <button
                                          type="button"
                                          className={`${styles.btn} ${styles.btnSmall}`}
                                          onClick={() => setModal({ kind: 'move', item, type: 'stock_in' })}
                                        >
                                          + Receive
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        className={`${styles.btn} ${styles.btnSmall}`}
                                        onClick={() => setModal({ kind: 'move', item, type: 'installation_use' })}
                                        disabled={num(item.quantity_on_hand) <= 0}
                                      >
                                        Use
                                      </button>
                                      {isSerialCategory(item.category) && (
                                        <button
                                          type="button"
                                          className={`${styles.btn} ${styles.btnSmall}`}
                                          onClick={() => setModal({ kind: 'serials', item })}
                                        >
                                          Serials
                                        </button>
                                      )}
                                      {isAdmin && (
                                        <button
                                          type="button"
                                          className={`${styles.btn} ${styles.btnSmall}`}
                                          onClick={() => setModal({ kind: 'item', item })}
                                        >
                                          Edit
                                        </button>
                                      )}
                                    </>
                                  ) : (
                                    isTenantAdmin && (
                                      <button
                                        type="button"
                                        className={`${styles.btn} ${styles.btnSmall}`}
                                        onClick={() => setArchived(item, false)}
                                      >
                                        Restore
                                      </button>
                                    )
                                  )}
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* ---------------- activity ---------------- */}
              <aside className={styles.panel} aria-label="Recent stock activity">
                <div className={styles.panelHead}>
                  <h2 className={styles.panelTitle}>Recent activity</h2>
                  <span className={styles.panelMeta}>last {movements.length}</span>
                </div>

                {loading ? (
                  <>
                    <div className={`${styles.skeleton} skeleton`} />
                    <div className={`${styles.skeleton} skeleton`} />
                  </>
                ) : movements.length === 0 ? (
                  <div className={styles.empty}>
                    <div className={styles.emptyIcon}>🧾</div>
                    <strong>No movements yet</strong>
                    Receiving, using or returning stock will appear here.
                  </div>
                ) : (
                  <div className={styles.feed}>
                    {movements.map((move) => {
                      const meta = MOVEMENT_LABEL[move.movement_type]
                      const item = itemById.get(move.item_id)
                      const client = move.client_id ? clientById.get(move.client_id) : null
                      const change = num(move.quantity_change)
                      return (
                        <div key={move.id} className={styles.feedRow}>
                          <span className={styles.feedIcon} aria-hidden="true">
                            {meta.icon}
                          </span>
                          <div>
                            <div className={styles.feedTitle}>{item?.name || 'Unknown item'}</div>
                            <div className={styles.feedSub}>
                              {meta.label}
                              {move.voided_at ? ' · CANCELLED (entered by mistake)' : ''}
                              {client?.customer_name ? ` · ${client.customer_name}` : ''}
                              {move.job_type ? ` · ${jobLabel(move.job_type)}` : ''}
                              {move.install_location ? ` · at ${move.install_location}` : ''}
                              {move.reference ? ` · ${move.reference}` : ''}
                              {move.expected_quantity != null && num(move.expected_quantity) !== change
                                ? ` · ⚠ receipt said ${fmtQty(num(move.expected_quantity))}`
                                : ''}
                              {move.created_by_name || move.created_by_email
                                ? ` · by ${move.created_by_name || move.created_by_email}`
                                : ''}
                              {move.notes ? ` — ${move.notes}` : ''}
                            </div>
                          </div>
                          <div>
                            <div
                              className={styles.feedQty}
                              style={{
                                color: change >= 0 ? 'var(--good)' : 'var(--warn)',
                                ...(move.voided_at ? { textDecoration: 'line-through', opacity: 0.6 } : {}),
                              }}
                            >
                              {change > 0 ? '+' : ''}
                              {fmtQty(change)}
                            </div>
                            <div className={styles.feedTime}>{timeAgo(move.created_at)}</div>
                            {move.receipt_photo_path && (
                              <button
                                type="button"
                                className={styles.btn}
                                style={{ marginTop: 6, padding: '4px 8px', fontSize: 11 }}
                                onClick={() => setModal({ kind: 'photos', move })}
                              >
                                Proof
                              </button>
                            )}
                            {isTenantAdmin && move.movement_type === 'stock_in' && !move.voided_at && (
                              <button
                                type="button"
                                className={styles.btn}
                                style={{ marginTop: 6, padding: '4px 8px', fontSize: 11 }}
                                onClick={() => cancelReceipt(move, item?.name || 'this item')}
                              >
                                Cancel
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </aside>
            </div>
          </>
        )}
      </div>

      {modal?.kind === 'item' && (
        <ItemModal
          item={modal.item}
          initialBarcode={modal.barcode}
          locations={locations}
          tenantId={tenantId}
          onClose={() => setModal(null)}
          onArchive={modal.item && isTenantAdmin ? () => { setModal(null); setArchived(modal.item as Item, true) } : undefined}
          onSaved={(message) => {
            setModal(null)
            setNotice(message)
            load(true)
          }}
        />
      )}

      {modal?.kind === 'kits' && (
        <KitsModal
          kits={kits}
          items={activeItems}
          tenantId={tenantId}
          onClose={() => setModal(null)}
          onChanged={(message) => {
            setNotice(message)
            load(true)
          }}
        />
      )}

      {modal?.kind === 'bulk' && (
        <BulkModal
          items={activeItems}
          tenantId={tenantId}
          email={email}
          onClose={() => setModal(null)}
          onSaved={(message) => {
            setModal(null)
            setNotice(message)
            load(true)
          }}
        />
      )}

      {scanning && <BarcodeScanner title="Find item by barcode" onDetected={handleScan} onClose={() => setScanning(false)} />}

      {modal?.kind === 'photos' && (
        <PhotosModal
          move={modal.move}
          itemName={itemById.get(modal.move.item_id)?.name || 'Stock received'}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'serials' && <SerialsModal item={modal.item} onClose={() => setModal(null)} />}

      {modal?.kind === 'move' && (
        <MoveModal
          item={modal.item}
          initialType={modal.type}
          allowedTypes={allowedMoves}
          items={activeItems}
          clients={clients}
          email={email}
          onClose={() => setModal(null)}
          onSaved={(message) => {
            setModal(null)
            setNotice(message)
            load(true)
          }}
        />
      )}
    </main>
  )
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function Stat({
  label,
  value,
  hint,
  tone,
  delay,
}: {
  label: string
  value: string
  hint: string
  tone?: string
  delay: number
}) {
  return (
    <div className={styles.stat} style={{ ['--d' as string]: `${delay}ms`, ['--tone' as string]: tone }}>
      <div className={styles.statLabel}>{label}</div>
      <div className={styles.statValue}>{value}</div>
      <div className={styles.statHint}>{hint}</div>
    </div>
  )
}

function ModalShell({
  title,
  subtitle,
  onClose,
  children,
}: {
  title: string
  subtitle?: string
  onClose: () => void
  children: React.ReactNode
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className={styles.backdrop} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className={styles.modal} role="dialog" aria-modal="true" aria-label={title}>
        <div className={styles.modalHead}>
          <div>
            <h2 className={styles.modalTitle}>{title}</h2>
            {subtitle && <p className={styles.modalSub}>{subtitle}</p>}
          </div>
          <button type="button" className={styles.close} onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Receiving stock: arrived -> received (counted) -> compared with the receipt
// -> proof photos of the receiver, the receipt and the stock that came.
// The database refuses a "Stock received" movement without all three photos.
// ---------------------------------------------------------------------------

type PhotoKind = 'receiver' | 'receipt' | 'stock'
type ReceivingFiles = Record<PhotoKind, File | null>
type PhotoColumn = 'receiver_photo_path' | 'receipt_photo_path' | 'stock_photo_path'

const RECEIPTS_BUCKET = 'stock-receipts'

const PHOTO_KINDS: { kind: PhotoKind; label: string; capture: 'user' | 'environment'; column: PhotoColumn }[] = [
  { kind: 'stock', label: 'The stock that came', capture: 'environment', column: 'stock_photo_path' },
  { kind: 'receiver', label: 'You (the receiver)', capture: 'user', column: 'receiver_photo_path' },
  { kind: 'receipt', label: 'The receipt', capture: 'environment', column: 'receipt_photo_path' },
]

const RECEIVING_STEPS = ['Arrived', 'Received', 'Compared', 'Proof']

const noPhotos = (): ReceivingFiles => ({ receiver: null, receipt: null, stock: null })

// An error message when a photo is missing, or '' when all three are there.
function missingPhotos(files: ReceivingFiles) {
  const missing = PHOTO_KINDS.filter((p) => !files[p.kind]).map((p) => p.label.toLowerCase())
  return missing.length ? `Proof needed — add a photo of: ${missing.join(', ')}.` : ''
}

// Phone photos are large; shrink to 1600px JPEG so uploads are quick on mobile data.
async function shrinkPhoto(file: File): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(bitmap.width * scale)
    canvas.height = Math.round(bitmap.height * scale)
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close()
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82))
    if (blob) return blob
  } catch {
    // Fall back to the original file.
  }
  return file
}

async function uploadReceivingPhotos(supabase: ReturnType<typeof createClient>, tenantId: string, files: ReceivingFiles) {
  const batch = crypto.randomUUID()
  const paths = {} as Record<PhotoColumn, string>
  for (const { kind, column } of PHOTO_KINDS) {
    const file = files[kind]
    if (!file) throw new Error(missingPhotos(files))
    const blob = await shrinkPhoto(file)
    const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg'
    const path = `${tenantId}/${batch}/${kind}.${ext}`
    const { error } = await supabase.storage
      .from(RECEIPTS_BUCKET)
      .upload(path, blob, { upsert: false, contentType: blob.type || 'image/jpeg' })
    if (error) throw new Error(`Could not upload the ${kind} photo: ${error.message}`)
    paths[column] = path
  }
  return paths
}

function ReceivingSteps({ done }: { done: boolean[] }) {
  return (
    <ol style={{ display: 'flex', flexWrap: 'wrap', gap: 6, listStyle: 'none', margin: 0, padding: 0, fontSize: 12 }}>
      {RECEIVING_STEPS.map((step, index) => (
        <li
          key={step}
          style={{
            padding: '4px 10px',
            borderRadius: 999,
            fontWeight: 700,
            border: `1px solid ${done[index] ? 'var(--good)' : 'rgba(127,127,127,.4)'}`,
            color: done[index] ? 'var(--good)' : 'inherit',
            opacity: done[index] ? 1 : 0.75,
          }}
        >
          {done[index] ? '✓' : index + 1}. {step}
        </li>
      ))}
    </ol>
  )
}

function ReceivingPhotoPicker({ files, onChange }: { files: ReceivingFiles; onChange: (files: ReceivingFiles) => void }) {
  const previews = useMemo(() => {
    const urls: Partial<Record<PhotoKind, string>> = {}
    for (const { kind } of PHOTO_KINDS) {
      const file = files[kind]
      if (file) urls[kind] = URL.createObjectURL(file)
    }
    return urls
  }, [files])

  useEffect(() => () => Object.values(previews).forEach((url) => url && URL.revokeObjectURL(url)), [previews])

  return (
    <div className={styles.field}>
      <span className={styles.label}>Proof photos (required)</span>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8 }}>
        {PHOTO_KINDS.map(({ kind, label, capture }) => (
          <label
            key={kind}
            style={{
              display: 'grid',
              gap: 6,
              padding: 8,
              borderRadius: 10,
              border: `1px dashed ${files[kind] ? 'var(--good)' : 'rgba(127,127,127,.45)'}`,
              cursor: 'pointer',
              textAlign: 'center',
              fontSize: 12,
            }}
          >
            {previews[kind] ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={previews[kind]} alt={label} style={{ width: '100%', height: 90, objectFit: 'cover', borderRadius: 6 }} />
            ) : (
              <span style={{ height: 90, display: 'grid', placeItems: 'center', fontSize: 28 }} aria-hidden="true">
                📷
              </span>
            )}
            <span>{files[kind] ? `✓ ${label}` : label}</span>
            <input
              type="file"
              accept="image/*"
              capture={capture}
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0] || null
                if (file && !file.type.startsWith('image/')) return
                onChange({ ...files, [kind]: file })
              }}
            />
          </label>
        ))}
      </div>
      <span className={styles.hint}>Take a photo of the stock that came, yourself, and the receipt.</span>
    </div>
  )
}

function PhotosModal({ move, itemName, onClose }: { move: Movement; itemName: string; onClose: () => void }) {
  const supabase = useMemo(() => createClient(), [])
  const [urls, setUrls] = useState<Partial<Record<PhotoKind, string>>>({})
  const [error, setError] = useState('')
  const counted = num(move.quantity_change)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const next: Partial<Record<PhotoKind, string>> = {}
      for (const { kind, column } of PHOTO_KINDS) {
        const path = move[column]
        if (!path) continue
        const { data, error: signError } = await supabase.storage.from(RECEIPTS_BUCKET).createSignedUrl(path, 600)
        if (signError && !cancelled) setError(friendlyError(signError))
        if (data?.signedUrl) next[kind] = data.signedUrl
      }
      if (!cancelled) setUrls(next)
    })()
    return () => {
      cancelled = true
    }
  }, [move, supabase])

  return (
    <ModalShell
      title={`Receiving proof — ${itemName}`}
      subtitle={`${move.created_by_name || move.created_by_email || 'Unknown'} · ${new Date(move.created_at).toLocaleString()}`}
      onClose={onClose}
    >
      {move.expected_quantity != null && (
        <p style={{ margin: '0 0 12px', fontWeight: 700, color: num(move.expected_quantity) === counted ? 'var(--good)' : 'var(--warn)' }}>
          Receipt: {fmtQty(num(move.expected_quantity))} · Counted: {fmtQty(counted)}
          {num(move.expected_quantity) === counted ? ' ✓' : ' ⚠'}
        </p>
      )}
      {error && <div className={styles.formError} role="alert">{error}</div>}
      <div style={{ display: 'grid', gap: 12 }}>
        {PHOTO_KINDS.map(({ kind, label }) => (
          <figure key={kind} style={{ margin: 0 }}>
            <figcaption className={styles.label} style={{ marginBottom: 6 }}>{label}</figcaption>
            {urls[kind] ? (
              <a href={urls[kind]} target="_blank" rel="noreferrer">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={urls[kind]} alt={label} style={{ width: '100%', maxHeight: 360, objectFit: 'contain', borderRadius: 8 }} />
              </a>
            ) : (
              <div className={`${styles.skeleton} skeleton`} />
            )}
          </figure>
        ))}
      </div>
    </ModalShell>
  )
}

function ItemModal({
  item,
  initialBarcode,
  locations,
  tenantId,
  onClose,
  onSaved,
  onArchive,
}: {
  item: Item | null
  initialBarcode?: string
  locations: string[]
  tenantId: string
  onClose: () => void
  onSaved: (message: string) => void
  onArchive?: () => void
}) {
  const supabase = useMemo(() => createClient(), [])
  const [name, setName] = useState(item?.name || '')
  const [sku, setSku] = useState(item?.sku || '')
  const [category, setCategory] = useState<Category>(item?.category || 'cable')
  const [unit, setUnit] = useState<Unit>(item?.unit || 'pc')
  const [reorder, setReorder] = useState(item ? String(item.reorder_level) : '0')
  const [cost, setCost] = useState(item?.unit_cost != null ? String(item.unit_cost) : '')
  const [location, setLocation] = useState(item?.location || '')
  const [newLocation, setNewLocation] = useState(false)
  const [barcode, setBarcode] = useState(item?.barcode || initialBarcode || '')
  const [scanning, setScanning] = useState(false)
  const [notes, setNotes] = useState(item?.notes || '')
  const [initial, setInitial] = useState('')
  const [photos, setPhotos] = useState<ReceivingFiles>(noPhotos)
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')
  // The cost the user already confirmed after a "check this cost" warning.
  const [costOk, setCostOk] = useState<string | null>(null)

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setFormError('')

    if (!name.trim()) return setFormError('Give the item a name.')
    const reorderNum = Number(reorder || 0)
    if (!Number.isFinite(reorderNum) || reorderNum < 0) return setFormError('Reorder level must be 0 or more.')
    const costNum = cost.trim() === '' ? null : Number(cost)
    if (costNum !== null && (!Number.isFinite(costNum) || costNum < 0)) return setFormError('Unit cost must be 0 or more.')
    const initialNum = initial.trim() === '' ? 0 : Number(initial)
    if (!Number.isFinite(initialNum) || initialNum < 0) return setFormError('Opening stock must be 0 or more.')
    if (!item && initialNum > 0 && missingPhotos(photos)) return setFormError(missingPhotos(photos))

    // PKC 2027-01-02: a roll price typed as the per-meter cost made December's profit -₱10.7M.
    // Every stock received takes this cost, so ask once when it looks far off.
    const costWarning = costCheck(item?.unit_cost ?? null, costNum, unitOne(unit), !item ? initialNum : 0)
    if (costWarning && costOk !== cost) {
      setCostOk(cost)
      return setFormError(`${costWarning} If it is right, press Save again.`)
    }

    const fields = {
      name: name.trim(),
      sku: sku.trim() || null,
      barcode: barcode.trim() || null,
      category,
      unit,
      reorder_level: reorderNum,
      unit_cost: costNum,
      location: location.trim() || null,
      notes: notes.trim() || null,
    }

    setBusy(true)
    try {
      if (item) {
        const { error } = await supabase.from('inventory_items').update(fields).eq('id', item.id)
        if (error) throw error
        onSaved(`${fields.name} updated.`)
        return
      }

      const { data, error } = await supabase
        .from('inventory_items')
        .insert({ ...fields, tenant_id: tenantId })
        .select('id')
        .single()
      if (error) throw error

      // Opening stock goes through the ledger like every other change.
      if (initialNum > 0) {
        const {
          data: { session },
        } = await supabase.auth.getSession()
        const paths = await uploadReceivingPhotos(supabase, tenantId, photos)
        const { error: moveError } = await supabase.from('inventory_movements').insert({
          item_id: data.id,
          movement_type: 'stock_in',
          quantity_change: initialNum,
          reference: 'Opening stock',
          created_by_email: session?.user.email || null,
          ...paths,
        })
        if (moveError) throw moveError
      }
      onSaved(`${fields.name} added.`)
    } catch (err) {
      const message = err instanceof Error ? err.message : (err as { message?: string })?.message || 'Could not save.'
      setFormError(
        /inventory_items_tenant_barcode_key/i.test(message)
          ? 'Another item already uses that barcode.'
          : /duplicate key|inventory_items_tenant_sku_key/i.test(message)
            ? 'Another item already uses that SKU.'
            : message,
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalShell
      title={item ? 'Edit item' : 'Add inventory item'}
      subtitle={item ? 'Stock quantity changes through movements, not here.' : 'Create the item, then receive stock into it.'}
      onClose={onClose}
    >
      <form className={styles.form} onSubmit={save}>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="inv-name">Name</label>
          <input id="inv-name" className={styles.input} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Cat6 drop cable" autoFocus />
        </div>

        <div className={styles.row}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="inv-category">Category</label>
            <select id="inv-category" className={`${styles.select} ${styles.input}`} value={category} onChange={(e) => setCategory(e.target.value as Category)}>
              {CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="inv-unit">Counted in</label>
            <select id="inv-unit" className={`${styles.select} ${styles.input}`} value={unit} onChange={(e) => setUnit(e.target.value as Unit)}>
              {UNITS.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
            </select>
          </div>
        </div>

        <div className={styles.row}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="inv-sku">SKU (optional)</label>
            <input id="inv-sku" className={styles.input} value={sku} onChange={(e) => setSku(e.target.value)} placeholder="CAT6-DROP" />
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="inv-location">Location</label>
            {newLocation || locations.length === 0 ? (
              <input id="inv-location" className={styles.input} value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Main warehouse" autoFocus={newLocation} />
            ) : (
              <select
                id="inv-location"
                className={`${styles.select} ${styles.input}`}
                value={location}
                onChange={(e) => {
                  if (e.target.value === '__new') {
                    setNewLocation(true)
                    setLocation('')
                  } else setLocation(e.target.value)
                }}
              >
                <option value="">No location</option>
                {location && !locations.includes(location) && <option value={location}>{location}</option>}
                {locations.map((l) => (
                  <option key={l} value={l}>{l}</option>
                ))}
                <option value="__new">+ New location…</option>
              </select>
            )}
          </div>
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="inv-barcode">Barcode (optional)</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <input id="inv-barcode" className={styles.input} style={{ flex: 1 }} value={barcode} onChange={(e) => setBarcode(e.target.value)} placeholder="Scan or type the code on the box" autoComplete="off" />
            <button type="button" className={styles.btn} onClick={() => setScanning(true)}>Scan barcode</button>
          </div>
        </div>
        {scanning && (
          <BarcodeScanner
            onDetected={(code) => {
              setBarcode(code)
              setScanning(false)
            }}
            onClose={() => setScanning(false)}
          />
        )}

        <div className={styles.row}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="inv-reorder">Reorder level</label>
            <input id="inv-reorder" className={styles.input} type="number" min="0" step="any" inputMode="decimal" value={reorder} onChange={(e) => setReorder(e.target.value)} />
            <span className={styles.hint}>Alert when stock falls to this.</span>
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="inv-cost">Unit cost (₱)</label>
            <input id="inv-cost" className={styles.input} type="number" min="0" step="any" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="0.00" />
            <span className={styles.hint}>Cost of one {unitOne(unit)}{unit === 'm' || unit === 'pc' ? ', not a whole roll or box' : ''}.</span>
          </div>
        </div>

        {!item && (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="inv-initial">Opening stock (optional)</label>
            <input id="inv-initial" className={styles.input} type="number" min="0" step="any" inputMode="decimal" value={initial} onChange={(e) => setInitial(e.target.value)} placeholder="0" />
            <span className={styles.hint}>Recorded as a “Stock received” movement.</span>
          </div>
        )}

        {!item && Number(initial) > 0 && <ReceivingPhotoPicker files={photos} onChange={setPhotos} />}

        <div className={styles.field}>
          <label className={styles.label} htmlFor="inv-notes">Notes</label>
          <textarea id="inv-notes" className={styles.textarea} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>

        {formError && <div className={styles.formError} role="alert">{formError}</div>}

        <div className={styles.formFooter}>
          {onArchive && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              onClick={() => {
                onArchive()
              }}
              disabled={busy}
            >
              Remove item
            </button>
          )}
          <button type="button" className={styles.btn} onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy}>
            {busy ? 'Saving…' : item ? 'Save changes' : 'Add item'}
          </button>
        </div>
      </form>
    </ModalShell>
  )
}

function KitsModal({
  kits,
  items,
  tenantId,
  onClose,
  onChanged,
}: {
  kits: Kit[]
  items: Item[]
  tenantId: string
  onClose: () => void
  onChanged: (message: string) => void
}) {
  const supabase = useMemo(() => createClient(), [])
  const itemName = (id: string) => items.find((i) => i.id === id)?.name || 'Archived item'
  const [name, setName] = useState('')
  const [jobType, setJobType] = useState<JobType>('new_installation')
  const [description, setDescription] = useState('')
  const [lines, setLines] = useState<{ itemId: string; qty: string }[]>([{ itemId: items[0]?.id || '', qty: '1' }])
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')

  async function create(event: React.FormEvent) {
    event.preventDefault()
    setFormError('')
    if (!name.trim()) return setFormError('Give the kit a name.')
    const valid = lines.filter((l) => l.itemId)
    if (valid.length === 0) return setFormError('Add at least one material.')
    if (new Set(valid.map((l) => l.itemId)).size !== valid.length) return setFormError('Each material can only appear once.')
    if (valid.some((l) => !(Number(l.qty) > 0))) return setFormError('Every quantity must be greater than zero.')

    setBusy(true)
    const { data: kit, error } = await supabase
      .from('inventory_kits')
      .insert({ tenant_id: tenantId, name: name.trim(), job_type: jobType, description: description.trim() || null })
      .select('id')
      .single()
    if (error || !kit) {
      setBusy(false)
      return setFormError(friendlyError(error, 'Could not create the kit.'))
    }
    const { error: lineError } = await supabase
      .from('inventory_kit_items')
      .insert(valid.map((l) => ({ kit_id: kit.id, tenant_id: tenantId, item_id: l.itemId, quantity: Number(l.qty) })))
    if (lineError) {
      // Do not leave a half-built kit behind.
      await supabase.from('inventory_kits').delete().eq('id', kit.id)
      setBusy(false)
      return setFormError(friendlyError(lineError))
    }
    setBusy(false)
    setName('')
    setDescription('')
    setLines([{ itemId: items[0]?.id || '', qty: '1' }])
    onChanged(`Kit "${name.trim()}" saved. Technicians will see it for ${jobLabel(jobType).toLowerCase()} jobs.`)
  }

  async function remove(kit: Kit) {
    const done = await adminDelete({
      kind: 'kit',
      id: kit.id,
      title: `Delete the kit "${kit.name}"?`,
      message: 'The kit is deleted for good. Stock items are not affected.',
    })
    if (done) onChanged(`Kit "${kit.name}" deleted.`)
  }

  return (
    <ModalShell
      title="Recommended kits"
      subtitle="Ready-made material sets. Technicians pick one in the mobile app, then add, swap or remove items."
      onClose={onClose}
    >
      <div className={styles.form}>
        {kits.length === 0 ? (
          <div className={styles.feedSub}>No kits yet. Create the first one below.</div>
        ) : (
          kits.map((kit) => (
            <div key={kit.id} className={styles.feedRow}>
              <span className={styles.feedIcon} aria-hidden="true">🧰</span>
              <div>
                <div className={styles.feedTitle}>{kit.name} · {jobLabel(kit.job_type)}</div>
                <div className={styles.feedSub}>
                  {kit.inventory_kit_items.map((k) => `${fmtQty(num(k.quantity))}× ${itemName(k.item_id)}`).join(', ') || 'No items'}
                </div>
              </div>
              <button type="button" className={styles.btn} onClick={() => remove(kit)}>Delete</button>
            </div>
          ))
        )}
      </div>

      <form className={styles.form} onSubmit={create}>
        <div className={styles.row}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="kit-name">New kit name</label>
            <input id="kit-name" className={styles.input} value={name} onChange={(e) => setName(e.target.value)} placeholder="Standard home fiber install" />
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="kit-job">Job type</label>
            <select id="kit-job" className={`${styles.select} ${styles.input}`} value={jobType} onChange={(e) => setJobType(e.target.value as JobType)}>
              {JOB_TYPES.map((j) => (
                <option key={j.value} value={j.value}>{j.label}</option>
              ))}
            </select>
          </div>
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="kit-desc">Description (optional)</label>
          <input id="kit-desc" className={styles.input} value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>

        {lines.map((line, index) => (
          <div className={styles.row} key={index}>
            <div className={styles.field}>
              <label className={styles.label} htmlFor={`kit-item-${index}`}>Material</label>
              <select
                id={`kit-item-${index}`}
                className={`${styles.select} ${styles.input}`}
                value={line.itemId}
                onChange={(e) => setLines(lines.map((l, i) => (i === index ? { ...l, itemId: e.target.value } : l)))}
              >
                {items.map((i) => (
                  <option key={i.id} value={i.id}>{i.name}</option>
                ))}
              </select>
            </div>
            <div className={styles.field}>
              <label className={styles.label} htmlFor={`kit-qty-${index}`}>Quantity</label>
              <input
                id={`kit-qty-${index}`}
                className={styles.input}
                type="number"
                min="0"
                step="any"
                value={line.qty}
                onChange={(e) => setLines(lines.map((l, i) => (i === index ? { ...l, qty: e.target.value } : l)))}
              />
            </div>
          </div>
        ))}

        <div>
          <button type="button" className={styles.btn} onClick={() => setLines([...lines, { itemId: items[0]?.id || '', qty: '1' }])}>
            + Add material
          </button>
          {lines.length > 1 && (
            <button type="button" className={styles.btn} onClick={() => setLines(lines.slice(0, -1))}>
              Remove last
            </button>
          )}
        </div>

        {formError && <div className={styles.formError} role="alert">{formError}</div>}

        <div className={styles.formFooter}>
          <button type="button" className={styles.btn} onClick={onClose} disabled={busy}>Close</button>
          <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy || items.length === 0}>
            {busy ? 'Saving…' : 'Create kit'}
          </button>
        </div>
      </form>
    </ModalShell>
  )
}

const SERIAL_STATUS: Record<string, { label: string; tone: string }> = {
  in_stock: { label: 'In stock', tone: 'var(--good)' },
  deployed: { label: 'Installed', tone: 'var(--accent, #22d3ee)' },
  returned: { label: 'Returned from client', tone: 'var(--warn)' },
  damaged: { label: 'Damaged', tone: 'var(--bad)' },
  removed: { label: 'Removed', tone: 'inherit' },
}

type SerialRow = {
  serial: string
  status: string
  received_at: string
  deployed_at: string | null
  clients: { customer_name: string | null } | { customer_name: string | null }[] | null
}

// Every unit of a router/ONU or switch, where it is now.
function SerialsModal({ item, onClose }: { item: Item; onClose: () => void }) {
  const supabase = useMemo(() => createClient(), [])
  const [rows, setRows] = useState<SerialRow[] | null>(null)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')

  useEffect(() => {
    let cancelled = false
    void supabase
      .from('inventory_serials')
      .select('serial, status, received_at, deployed_at, clients(customer_name)')
      .eq('item_id', item.id)
      .order('received_at', { ascending: false })
      .limit(1000)
      .then(({ data, error: e }) => {
        if (cancelled) return
        if (e) setError(friendlyError(e))
        else setRows((data || []) as SerialRow[])
      })
    return () => {
      cancelled = true
    }
  }, [item.id, supabase])

  const shown = (rows || []).filter((r) => !filter || r.serial.includes(filter.trim().toUpperCase()))
  const counts = (rows || []).reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {})
  const clientName = (r: SerialRow) => (Array.isArray(r.clients) ? r.clients[0]?.customer_name : r.clients?.customer_name) || ''

  return (
    <ModalShell title={`Serial numbers · ${item.name}`} subtitle="Each unit received, and where it is now." onClose={onClose}>
      <div className={styles.form}>
        {error && <div className={styles.formError} role="alert">{error}</div>}
        {rows === null && !error ? (
          <p className={styles.hint}>Loading…</p>
        ) : (
          <>
            <p className={styles.hint}>
              {Object.keys(SERIAL_STATUS).filter((k) => counts[k]).map((k) => `${SERIAL_STATUS[k].label}: ${counts[k]}`).join(' · ') || 'No serial numbers yet. Receive stock to add them.'}
            </p>
            {(rows || []).length > 0 && (
              <input className={styles.input} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search a serial number" aria-label="Search a serial number" />
            )}
            <div className={styles.tableWrap} style={{ maxHeight: 380, overflow: 'auto' }}>
              <table className={styles.table}>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.serial}>
                      <td><code>{r.serial}</code></td>
                      <td>
                        <span style={{ color: SERIAL_STATUS[r.status]?.tone, fontWeight: 700 }}>{SERIAL_STATUS[r.status]?.label || r.status}</span>
                        {clientName(r) && <div className={styles.itemSub}>{clientName(r)}</div>}
                      </td>
                      <td className={styles.itemSub}>
                        {new Date(r.deployed_at || r.received_at).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        <div className={styles.formFooter}>
          <button type="button" className={styles.btn} onClick={onClose}>Close</button>
        </div>
      </div>
    </ModalShell>
  )
}

function MoveModal({
  item,
  initialType,
  allowedTypes,
  items,
  clients,
  email,
  onClose,
  onSaved,
}: {
  item: Item | null
  initialType: MovementType
  allowedTypes: MovementType[]
  items: Item[]
  clients: ClientRow[]
  email: string
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const supabase = useMemo(() => createClient(), [])
  const [itemId, setItemId] = useState(item?.id || items[0]?.id || '')
  const [type, setType] = useState<MovementType>(allowedTypes.includes(initialType) ? initialType : allowedTypes[0])
  const [quantity, setQuantity] = useState('')
  const [direction, setDirection] = useState<'add' | 'remove'>('add')
  const [clientId, setClientId] = useState('')
  const [reference, setReference] = useState('')
  const [notes, setNotes] = useState('')
  const [expected, setExpected] = useState('')
  // Receiving: how many of the counted items arrived broken (written off right away).
  const [damagedQty, setDamagedQty] = useState('')
  const [photos, setPhotos] = useState<ReceivingFiles>(noPhotos)
  const [scanning, setScanning] = useState(false)
  const [scanFor, setScanFor] = useState<'item' | 'serial'>('item')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')
  // Serial-tracked items (routers/ONUs, switches): one serial per unit.
  const [serials, setSerials] = useState<string[]>([])
  const [serialInput, setSerialInput] = useState('')
  const [brokenSerials, setBrokenSerials] = useState<string[]>([])
  const [picked, setPicked] = useState<string[]>([])
  const [loadedStock, setLoadedStock] = useState<{ itemId: string; serials: string[] } | null>(null)

  const selected = items.find((i) => i.id === itemId) || null
  const receiving = type === 'stock_in'
  const serialItem = Boolean(selected && isSerialCategory(selected.category))
  const scanSerials = serialItem && receiving
  const pickSerials = serialItem && (type === 'damaged' || type === 'stock_out')
  const counted = scanSerials ? serials.length : Number(quantity)
  const onReceipt = Number(expected)
  const compared = (scanSerials ? serials.length > 0 : quantity.trim() !== '') && expected.trim() !== '' && Number.isFinite(counted) && Number.isFinite(onReceipt)

  // Writing off or removing units of a serial item: list the ones in stock to tick.
  useEffect(() => {
    if (!pickSerials || !itemId) return
    let cancelled = false
    void supabase
      .from('inventory_serials')
      .select('serial')
      .eq('item_id', itemId)
      .eq('status', 'in_stock')
      .order('serial')
      .then(({ data }) => {
        if (!cancelled) setLoadedStock({ itemId, serials: (data || []).map((r) => String(r.serial)) })
      })
    return () => {
      cancelled = true
    }
  }, [pickSerials, itemId, supabase])
  const stockSerials = loadedStock?.itemId === itemId ? loadedStock.serials : null
  const pickedHere = picked.filter((s) => stockSerials?.includes(s))

  function chooseItem(id: string) {
    setItemId(id)
    setSerials([])
    setBrokenSerials([])
    setPicked([])
  }

  function addSerial(raw: string) {
    const value = cleanSerial(raw)
    if (value.length < 3) return setFormError('A serial number has at least 3 characters.')
    if (serials.includes(value)) return setFormError(`${value} is already in the list.`)
    setSerials((current) => [...current, value])
    setSerialInput('')
    setFormError('')
  }
  const gap = compared ? counted - onReceipt : 0
  const needsClient = type === 'installation_use'
  const optionalClient = type === 'return'

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setFormError('')

    if (!selected) return setFormError('Choose an item.')
    if (scanSerials && serials.length === 0) return setFormError('Scan or type the serial number of each unit.')
    if (pickSerials && pickedHere.length === 0) return setFormError('Tick the serial number of each unit.')
    const qty = scanSerials ? serials.length : pickSerials ? pickedHere.length : Number(quantity)
    if (!Number.isFinite(qty) || qty <= 0) return setFormError('Enter a quantity greater than zero.')
    if (needsClient && !clientId) return setFormError('Select the client installation these materials were used on.')
    if (receiving) {
      if (expected.trim() === '' || !Number.isFinite(onReceipt) || onReceipt < 0) {
        return setFormError('Type the quantity written on the receipt.')
      }
      if (gap !== 0 && !notes.trim()) return setFormError('The count does not match the receipt. Explain what happened in Notes.')
      if (missingPhotos(photos)) return setFormError(missingPhotos(photos))
    }
    const brokenList = scanSerials ? brokenSerials.filter((s) => serials.includes(s)) : []
    const broken = scanSerials ? brokenList.length : receiving && damagedQty.trim() !== '' ? Number(damagedQty) : 0
    if (!Number.isFinite(broken) || broken < 0) return setFormError('Enter how many arrived damaged, or leave it empty.')
    if (broken > qty) return setFormError('Damaged cannot be more than what was received.')
    if ((type === 'damaged' || broken > 0) && !notes.trim()) return setFormError('Say what is damaged and how in Notes.')

    const removes = type === 'installation_use' || type === 'stock_out' || type === 'damaged' || (type === 'adjustment' && direction === 'remove')
    const change = removes ? -qty : qty

    if (removes && qty > num(selected.quantity_on_hand)) {
      return setFormError(`Only ${fmtQty(num(selected.quantity_on_hand))} ${unitLabel(selected.unit)} on hand.`)
    }

    setBusy(true)
    let error: { message: string } | null = null
    try {
      const proof = receiving
        ? { ...(await uploadReceivingPhotos(supabase, selected.tenant_id, photos)), expected_quantity: onReceipt }
        : {}
      ;({ error } = await supabase.from('inventory_movements').insert({
        item_id: selected.id,
        movement_type: type,
        quantity_change: change,
        client_id: clientId || null,
        reference: reference.trim() || null,
        notes: notes.trim() || null,
        created_by_email: email || null,
        ...proof,
        ...(scanSerials ? { serials } : pickSerials ? { serials: pickedHere } : {}),
      }))
      if (!error && broken > 0) {
        ;({ error } = await supabase.from('inventory_movements').insert({
          item_id: selected.id,
          movement_type: 'damaged',
          quantity_change: -broken,
          reference: reference.trim() || null,
          notes: `Damaged on arrival: ${notes.trim()}`,
          created_by_email: email || null,
          ...(brokenList.length ? { serials: brokenList } : {}),
        }))
        if (error) error = { message: `Received, but the damaged count was not saved: ${error.message}. Record it as Damaged.` }
      }
    } catch (err) {
      error = { message: err instanceof Error ? err.message : 'Could not upload the photos.' }
    }
    setBusy(false)

    if (error) {
      setFormError(friendlyError(error))
      return
    }

    const client = clients.find((c) => c.id === clientId)
    onSaved(
      `${MOVEMENT_LABEL[type].label}: ${fmtQty(qty)} ${unitLabel(selected.unit)} of ${selected.name}${
        client?.customer_name ? ` for ${client.customer_name}` : ''
      }.`,
    )
  }

  return (
    <ModalShell
      title="Record stock movement"
      subtitle="Every change is saved to the ledger with who made it and when."
      onClose={onClose}
    >
      <form className={styles.form} onSubmit={save}>
        {receiving && (
          <ReceivingSteps
            done={[
              Boolean(selected),
              counted > 0,
              compared,
              !missingPhotos(photos),
            ]}
          />
        )}

        <div className={styles.field}>
          <label className={styles.label} htmlFor="mv-type">What happened</label>
          <select id="mv-type" className={`${styles.select} ${styles.input}`} value={type} onChange={(e) => setType(e.target.value as MovementType)}>
            {allowedTypes.map((t) => (
              <option key={t} value={t}>{MOVEMENT_LABEL[t].icon} {MOVEMENT_LABEL[t].label}</option>
            ))}
          </select>
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="mv-item">Item</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <select id="mv-item" className={`${styles.select} ${styles.input}`} style={{ flex: 1, minWidth: 0 }} value={itemId} onChange={(e) => chooseItem(e.target.value)}>
              {items.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name} — {fmtQty(num(i.quantity_on_hand))} {unitLabel(i.unit)}
                </option>
              ))}
            </select>
            <button type="button" className={styles.btn} onClick={() => { setScanFor('item'); setScanning(true) }}>Scan barcode</button>
          </div>
        </div>
        {scanning && (
          <BarcodeScanner
            onDetected={(code) => {
              setScanning(false)
              if (scanFor === 'serial') return addSerial(code)
              const found = findByCode(items, code)
              if (found) {
                chooseItem(found.id)
                setFormError('')
              } else setFormError(`No item has the barcode ${code}. Add it to the item first.`)
            }}
            onClose={() => setScanning(false)}
          />
        )}

        <div className={styles.row}>
          {scanSerials || pickSerials ? (
            <div className={styles.field}>
              <span className={styles.label}>{scanSerials ? 'Units received (one per serial)' : 'Units picked'}</span>
              <strong style={{ fontSize: 20 }}>{scanSerials ? serials.length : pickedHere.length}</strong>
            </div>
          ) : (
            <div className={styles.field}>
              <label className={styles.label} htmlFor="mv-qty">
                {receiving ? 'Actually received (count it)' : 'Quantity'}
                {selected ? ` (${unitLabel(selected.unit)})` : ''}
              </label>
              <input id="mv-qty" className={styles.input} type="number" min="0" step="any" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="0" autoFocus />
            </div>
          )}
          {type === 'adjustment' ? (
            <div className={styles.field}>
              <label className={styles.label} htmlFor="mv-dir">Direction</label>
              <select id="mv-dir" className={`${styles.select} ${styles.input}`} value={direction} onChange={(e) => setDirection(e.target.value as 'add' | 'remove')}>
                <option value="add">Add to count</option>
                <option value="remove">Remove from count</option>
              </select>
            </div>
          ) : (
            <div className={styles.field}>
              <label className={styles.label} htmlFor="mv-ref">Reference (optional)</label>
              <input id="mv-ref" className={styles.input} value={reference} onChange={(e) => setReference(e.target.value)} placeholder={type === 'stock_in' ? 'Supplier / PO #' : 'Ticket / job #'} />
            </div>
          )}
        </div>

        {scanSerials && (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="mv-serial">Serial numbers — scan or type one per unit</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                id="mv-serial"
                className={styles.input}
                style={{ flex: 1, minWidth: 0 }}
                value={serialInput}
                onChange={(e) => setSerialInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addSerial(serialInput)
                  }
                }}
                placeholder="e.g. ZTEGC1234567, then Enter"
                autoComplete="off"
                autoFocus
              />
              <button type="button" className={styles.btn} onClick={() => addSerial(serialInput)}>Add</button>
              <button type="button" className={styles.btn} onClick={() => { setScanFor('serial'); setScanning(true) }}>Scan barcode</button>
            </div>
            <span className={styles.hint}>A barcode gun works too: scan into the box and it adds on Enter. Tick “damaged” for a unit that arrived broken.</span>
            {serials.length > 0 && (
              <ol style={{ margin: '6px 0 0', paddingLeft: 22, display: 'grid', gap: 4 }}>
                {serials.map((s) => (
                  <li key={s}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <code style={{ flex: 1, wordBreak: 'break-all' }}>{s}</code>
                      <label style={{ fontSize: 12, display: 'flex', gap: 4, alignItems: 'center' }}>
                        <input
                          type="checkbox"
                          checked={brokenSerials.includes(s)}
                          onChange={(e) => setBrokenSerials((current) => (e.target.checked ? [...current, s] : current.filter((x) => x !== s)))}
                        />
                        damaged
                      </label>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnSmall}`}
                        aria-label={`Remove ${s}`}
                        onClick={() => {
                          setSerials((current) => current.filter((x) => x !== s))
                          setBrokenSerials((current) => current.filter((x) => x !== s))
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}

        {pickSerials && (
          <div className={styles.field}>
            <span className={styles.label}>Which units? Tick their serial numbers</span>
            {stockSerials === null ? (
              <span className={styles.hint}>Loading serial numbers…</span>
            ) : stockSerials.length === 0 ? (
              <span className={styles.hint}>No unit of this item is in stock with a serial number.</span>
            ) : (
              <div style={{ display: 'grid', gap: 4, maxHeight: 220, overflow: 'auto' }}>
                {stockSerials.map((s) => (
                  <label key={s} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={picked.includes(s)}
                      onChange={(e) => setPicked((current) => (e.target.checked ? [...current, s] : current.filter((x) => x !== s)))}
                    />
                    <code>{s}</code>
                  </label>
                ))}
              </div>
            )}
          </div>
        )}

        {receiving && (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="mv-expected">Quantity on the receipt</label>
            <input id="mv-expected" className={styles.input} type="number" min="0" step="any" inputMode="decimal" value={expected} onChange={(e) => setExpected(e.target.value)} placeholder="What the receipt says" />
            {compared && (
              <span className={styles.hint} style={{ color: gap === 0 ? 'var(--good)' : 'var(--warn)', fontWeight: 700 }}>
                {gap === 0
                  ? '✓ Count matches the receipt.'
                  : `⚠ ${gap < 0 ? 'Short' : 'Over'} by ${fmtQty(Math.abs(gap))} — explain in Notes.`}
              </span>
            )}
          </div>
        )}

        {receiving && !scanSerials && (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="mv-damaged">Of those, arrived damaged (optional)</label>
            <input id="mv-damaged" className={styles.input} type="number" min="0" step="any" inputMode="decimal" value={damagedQty} onChange={(e) => setDamagedQty(e.target.value)} placeholder="0" />
            <span className={styles.hint}>Damaged ones are taken off the stock count right away. Say what is wrong in Notes.</span>
          </div>
        )}

        {type === 'damaged' && (
          <p className={styles.hint}>Damaged items are taken off the stock count. Say what is damaged and how in Notes (e.g. &quot;2 connectors cracked&quot;).</p>
        )}

        {(needsClient || optionalClient) && (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="mv-client">
              Client installation{optionalClient ? ' (optional)' : ''}
            </label>
            <select id="mv-client" className={`${styles.select} ${styles.input}`} value={clientId} onChange={(e) => setClientId(e.target.value)}>
              <option value="">{needsClient ? 'Select a client…' : 'Not linked to a client'}</option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>{c.customer_name || c.id}</option>
              ))}
            </select>
          </div>
        )}

        <div className={styles.field}>
          <label className={styles.label} htmlFor="mv-notes">Notes</label>
          <textarea id="mv-notes" className={styles.textarea} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={type === 'adjustment' ? 'Why is the count being corrected?' : type === 'damaged' ? 'What is damaged and how?' : receiving ? 'Damaged, missing or extra items?' : ''} />
        </div>

        {receiving && <ReceivingPhotoPicker files={photos} onChange={setPhotos} />}

        {formError && <div className={styles.formError} role="alert">{formError}</div>}

        <div className={styles.formFooter}>
          <button type="button" className={styles.btn} onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy}>
            {busy ? 'Saving…' : 'Save movement'}
          </button>
        </div>
      </form>
    </ModalShell>
  )
}

type NewRow = { name: string; category: Category; unit: Unit; qty: string; reorder: string }

const blankRow = (): NewRow => ({ name: '', category: 'other', unit: 'pc', qty: '', reorder: '' })

// Many items at once: receive stock into existing items, or create several new items.
// Everything still goes through the ledger (one stock_in per item), saved in a single request.
function BulkModal({
  items,
  tenantId,
  email,
  onClose,
  onSaved,
}: {
  items: Item[]
  tenantId: string | null
  email: string
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const supabase = useMemo(() => createClient(), [])
  const [mode, setMode] = useState<'restock' | 'new'>('restock')
  const [quantities, setQuantities] = useState<Record<string, string>>({})
  const [reference, setReference] = useState('')
  const [rows, setRows] = useState<NewRow[]>([blankRow(), blankRow(), blankRow()])
  const [expected, setExpected] = useState<Record<string, string>>({})
  const [photos, setPhotos] = useState<ReceivingFiles>(noPhotos)
  const [scanning, setScanning] = useState(false)
  const [scanNote, setScanNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')

  // Each scan counts one more of that item, so you can scan boxes as you unpack.
  function countScan(code: string) {
    const found = findByCode(items, code)
    if (!found) return setScanNote(`⚠ No item has the barcode ${code}.`)
    const next = Number(quantities[found.id] || 0) + 1
    setQuantities((current) => ({ ...current, [found.id]: String(next) }))
    setScanNote(`✓ ${found.name}: ${fmtQty(next)} counted`)
  }

  const setRow = (index: number, patch: Partial<NewRow>) =>
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)))

  async function saveRestock() {
    const entries = items
      .map((item) => ({ item, qty: Number(quantities[item.id] || 0) }))
      .filter((entry) => quantities[entry.item.id] !== undefined && quantities[entry.item.id] !== '')
    if (entries.some((entry) => !Number.isFinite(entry.qty) || entry.qty < 0)) {
      return setFormError('Quantities must be 0 or more.')
    }
    const received = entries.filter((entry) => entry.qty > 0)
    if (received.length === 0) return setFormError('Type a quantity next to at least one item.')
    const serialOne = received.find((entry) => isSerialCategory(entry.item.category))
    if (serialOne) {
      return setFormError(`${serialOne.item.name} needs a serial number per unit. Receive it on its own with + Receive.`)
    }
    const noReceipt = received.find((entry) => {
      const value = Number(expected[entry.item.id])
      return (expected[entry.item.id] ?? '').trim() === '' || !Number.isFinite(value) || value < 0
    })
    if (noReceipt) return setFormError(`Type the receipt quantity for ${noReceipt.item.name}.`)
    if (missingPhotos(photos)) return setFormError(missingPhotos(photos))
    if (new Set(received.map((entry) => entry.item.tenant_id)).size > 1) {
      return setFormError('Receive items from one company at a time.')
    }

    setBusy(true)
    try {
      // One delivery, one set of proof photos, shared by every line.
      const paths = await uploadReceivingPhotos(supabase, received[0].item.tenant_id, photos)
      const { error } = await supabase.from('inventory_movements').insert(
        received.map((entry) => {
          const onReceipt = Number(expected[entry.item.id])
          return {
            item_id: entry.item.id,
            movement_type: 'stock_in',
            quantity_change: entry.qty,
            expected_quantity: onReceipt,
            notes: onReceipt === entry.qty ? null : `Receipt said ${fmtQty(onReceipt)}, counted ${fmtQty(entry.qty)}.`,
            reference: reference.trim() || 'Bulk restock',
            created_by_email: email || null,
            ...paths,
          }
        }),
      )
      if (error) throw error
    } catch (err) {
      return setFormError(err instanceof Error ? friendlyError(err) : (err as { message?: string })?.message || 'Could not save.')
    } finally {
      setBusy(false)
    }
    onSaved(`Stock received for ${received.length} item${received.length === 1 ? '' : 's'}.`)
  }

  async function saveNew() {
    const filled = rows.filter((row) => row.name.trim())
    if (filled.length === 0) return setFormError('Type a name on at least one row.')
    for (const row of filled) {
      const qty = row.qty.trim() === '' ? 0 : Number(row.qty)
      const reorder = row.reorder.trim() === '' ? 0 : Number(row.reorder)
      if (qty > 0 && isSerialCategory(row.category)) {
        return setFormError(`"${row.name.trim()}" is a router/ONU or switch: add it with 0, then receive it with + Receive and scan each serial.`)
      }
      if (!Number.isFinite(qty) || qty < 0 || !Number.isFinite(reorder) || reorder < 0) {
        return setFormError(`Check the numbers on "${row.name.trim()}".`)
      }
    }
    if (!tenantId) return setFormError('Your account is not linked to a company yet.')
    if (filled.some((row) => Number(row.qty || 0) > 0) && missingPhotos(photos)) return setFormError(missingPhotos(photos))

    setBusy(true)
    try {
      const { data, error } = await supabase
        .from('inventory_items')
        .insert(
          filled.map((row) => ({
            tenant_id: tenantId,
            name: row.name.trim(),
            category: row.category,
            unit: row.unit,
            reorder_level: row.reorder.trim() === '' ? 0 : Number(row.reorder),
          })),
        )
        .select('id')
      if (error) throw error

      // The insert returns rows in the same order, so opening stock lines up with each row.
      const opening = (data || [])
        .map((created, index) => ({ id: created.id as string, qty: filled[index].qty.trim() === '' ? 0 : Number(filled[index].qty) }))
        .filter((entry) => entry.qty > 0)
      if (opening.length > 0) {
        const paths = await uploadReceivingPhotos(supabase, tenantId, photos)
        const { error: moveError } = await supabase.from('inventory_movements').insert(
          opening.map((entry) => ({
            item_id: entry.id,
            movement_type: 'stock_in',
            quantity_change: entry.qty,
            reference: 'Opening stock',
            created_by_email: email || null,
            ...paths,
          })),
        )
        if (moveError) throw moveError
      }
      onSaved(`${filled.length} item${filled.length === 1 ? '' : 's'} added.`)
    } catch (err) {
      setFormError(err instanceof Error ? friendlyError(err) : (err as { message?: string })?.message || 'Could not save.')
    } finally {
      setBusy(false)
    }
  }

  function save(event: React.FormEvent) {
    event.preventDefault()
    setFormError('')
    void (mode === 'restock' ? saveRestock() : saveNew())
  }

  return (
    <ModalShell
      title="Bulk add or restock"
      subtitle="Do many items in one go. Every change is still saved to the ledger."
      onClose={onClose}
    >
      <form className={styles.form} onSubmit={save}>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className={`${styles.btn} ${mode === 'restock' ? styles.btnPrimary : ''}`}
            onClick={() => setMode('restock')}
          >
            Restock existing
          </button>
          <button
            type="button"
            className={`${styles.btn} ${mode === 'new' ? styles.btnPrimary : ''}`}
            onClick={() => setMode('new')}
          >
            + Add new items
          </button>
        </div>

        {mode === 'restock' ? (
          <>
            <div className={styles.field}>
              <label className={styles.label} htmlFor="bulk-ref">Reference for all (optional)</label>
              <input
                id="bulk-ref"
                className={styles.input}
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="Supplier / PO #"
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label} htmlFor="bulk-scan">Count by barcode</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  id="bulk-scan"
                  className={styles.input}
                  style={{ flex: 1 }}
                  placeholder="Scan or type a barcode, then Enter"
                  autoComplete="off"
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return
                    e.preventDefault()
                    const input = e.currentTarget
                    if (input.value.trim()) countScan(input.value.trim())
                    input.value = ''
                  }}
                />
                <button type="button" className={styles.btn} onClick={() => setScanning(true)}>Scan barcode</button>
              </div>
              {scanNote && <span className={styles.hint}>{scanNote}</span>}
            </div>
            {scanning && (
              <BarcodeScanner
                title="Scan each item"
                onDetected={(code) => {
                  setScanning(false)
                  countScan(code)
                }}
                onClose={() => setScanning(false)}
              />
            )}
            <div style={{ maxHeight: '45vh', overflow: 'auto', display: 'grid', gap: 6 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 80px 80px', gap: 8, fontSize: 11, opacity: 0.7 }}>
                <span>Item</span>
                <span>On receipt</span>
                <span>Counted</span>
              </div>
              {items.map((item) => {
                const rawCount = quantities[item.id] ?? ''
                const rawReceipt = expected[item.id] ?? ''
                const mismatch = rawCount !== '' && rawReceipt !== '' && Number(rawCount) !== Number(rawReceipt)
                return (
                <div
                  key={item.id}
                  style={{ display: 'grid', gridTemplateColumns: '1fr 80px 80px', gap: 8, alignItems: 'center' }}
                >
                  <div>
                    <strong>{item.name}</strong>
                    <div style={{ opacity: 0.6, fontSize: 12 }}>
                      {fmtQty(num(item.quantity_on_hand))} {unitLabel(item.unit)} on hand
                    </div>
                    {mismatch && (
                      <div style={{ color: 'var(--warn)', fontSize: 12, fontWeight: 700 }}>
                        ⚠ {Number(rawCount) < Number(rawReceipt) ? 'Short' : 'Over'} by{' '}
                        {fmtQty(Math.abs(Number(rawCount) - Number(rawReceipt)))}
                      </div>
                    )}
                  </div>
                  <input
                    className={styles.input}
                    type="number"
                    min="0"
                    step="any"
                    inputMode="decimal"
                    placeholder="Receipt"
                    aria-label={`Quantity on the receipt for ${item.name}`}
                    value={rawReceipt}
                    onChange={(e) => setExpected((current) => ({ ...current, [item.id]: e.target.value }))}
                  />
                  <input
                    className={styles.input}
                    type="number"
                    min="0"
                    step="any"
                    inputMode="decimal"
                    placeholder={`+ ${unitLabel(item.unit)}`}
                    aria-label={`Quantity received for ${item.name}`}
                    value={quantities[item.id] ?? ''}
                    onChange={(e) => setQuantities((current) => ({ ...current, [item.id]: e.target.value }))}
                  />
                </div>
                )
              })}
              {items.length === 0 && <div style={{ opacity: 0.6 }}>No items yet. Use Add new items.</div>}
            </div>
          </>
        ) : (
          <>
            <div style={{ maxHeight: '45vh', overflow: 'auto', display: 'grid', gap: 10 }}>
              {rows.map((row, index) => (
                <div
                  key={index}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))',
                    gap: 8,
                    paddingBottom: 10,
                    borderBottom: '1px solid rgba(255,255,255,.08)',
                  }}
                >
                  <input
                    className={styles.input}
                    style={{ gridColumn: '1 / -1' }}
                    placeholder="Item name"
                    aria-label={`Name, row ${index + 1}`}
                    value={row.name}
                    onChange={(e) => setRow(index, { name: e.target.value })}
                  />
                  <select
                    className={`${styles.select} ${styles.input}`}
                    aria-label={`Category, row ${index + 1}`}
                    value={row.category}
                    onChange={(e) => setRow(index, { category: e.target.value as Category })}
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>{c.label}</option>
                    ))}
                  </select>
                  <select
                    className={`${styles.select} ${styles.input}`}
                    aria-label={`Unit, row ${index + 1}`}
                    value={row.unit}
                    onChange={(e) => setRow(index, { unit: e.target.value as Unit })}
                  >
                    {UNITS.map((u) => (
                      <option key={u.value} value={u.value}>{u.label}</option>
                    ))}
                  </select>
                  <input
                    className={styles.input}
                    type="number"
                    min="0"
                    step="any"
                    inputMode="decimal"
                    placeholder="Opening stock"
                    aria-label={`Opening stock, row ${index + 1}`}
                    value={row.qty}
                    onChange={(e) => setRow(index, { qty: e.target.value })}
                  />
                  <input
                    className={styles.input}
                    type="number"
                    min="0"
                    step="any"
                    inputMode="decimal"
                    placeholder="Reorder level"
                    aria-label={`Reorder level, row ${index + 1}`}
                    value={row.reorder}
                    onChange={(e) => setRow(index, { reorder: e.target.value })}
                  />
                </div>
              ))}
            </div>
            <div>
              <button type="button" className={styles.btn} onClick={() => setRows((current) => [...current, blankRow(), blankRow(), blankRow()])}>
                + 3 more rows
              </button>
            </div>
          </>
        )}

        {(mode === 'restock' || rows.some((row) => Number(row.qty || 0) > 0)) && (
          <ReceivingPhotoPicker files={photos} onChange={setPhotos} />
        )}

        {formError && <div className={styles.formError} role="alert">{formError}</div>}

        <div className={styles.formFooter}>
          <button type="button" className={styles.btn} onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy}>
            {busy ? 'Saving…' : mode === 'restock' ? 'Receive stock' : 'Add items'}
          </button>
        </div>
      </form>
    </ModalShell>
  )
}
