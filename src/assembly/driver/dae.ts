import {
  closeDaeConnectionAPI,
  closeDaeConnectionsAPI,
  createDaeEventSource,
  createDaeProbeAPI,
  fetchDaeConnectionsAPI,
  fetchDaeCoreUpgradeAPI,
  fetchDaeFlowsAPI,
  fetchDaeGroupAPI,
  fetchDaeGroupsAPI,
  fetchDaeMemoryHistoryAPI,
  fetchDaeNodesAPI,
  fetchDaeProvidersAPI,
  fetchDaeRuleProvidersAPI,
  fetchDaeRulesAPI,
  fetchDaeRuntimeAPI,
  fetchDaeRuntimeMemoryAPI,
  fetchDaeRuntimeOutboundsAPI,
  fetchDaeTrafficHistoryAPI,
  fetchDaeVersionAPI,
  flushDaeDnsCacheAPI,
  probeDaeChannel,
  queryDaeDnsAPI,
  refreshDaeProviderAPI,
  refreshDaeRuleProviderAPI,
  selectDaeGroupMemberAPI,
  startDaeReloadAPI,
  updateDaeGeoDataAPI,
  upgradeDaeCoreAPI,
  upgradeDaeUIAPI,
  waitForDaeOperation,
} from '@/api/dae'
import { proxyMap, proxyProviederList } from '@/assembly/proxies/state'
import { IPV6_TEST_URL, LOG_LEVEL } from '@/constant'
import { showNotification } from '@/helper/notification'
import { activeBackend } from '@/store/setup'
import type {
  Connection,
  DaeConnection,
  DaeConnectionRawMessage,
  DaeDnsQueryResult,
  DaeFlowSummary,
  DaeGroup,
  DaeHealthObservation,
  DaeLogRecord,
  DaeNode,
  DaeProbeRequest,
  DaeProbeResult,
  DaeProvider,
  DaeRuntime,
  DNSQuery,
  History,
  Proxy,
  ProxyProvider,
  RuleProvider,
} from '@/types'
import axios from 'axios'
import pLimit from 'p-limit'
import { shallowRef, watch } from 'vue'
import type {
  ConnectionAccessor,
  ConnectionsPayload,
  Driver,
  MemorySample,
  MetricsHistory,
  ProxiesPayload,
  RulesPayload,
  Stream,
  TrafficSample,
} from './types'

const UI_UPGRADE_WAIT = 3 * 60 * 1000
const UI_UPGRADE_POLL = 2000

const isUIUpgradeRunning = (error: unknown) => {
  const response = (error as { response?: { status?: number; data?: unknown } })?.response
  if (response?.status !== 409) return false
  const body = response.data as { error?: { code?: string; message?: string } } | undefined
  return body?.error?.code === 'state_conflict' && /already running/i.test(body.error.message ?? '')
}

const isReloadInProgress = (error: unknown) => {
  const response = (error as { response?: { status?: number; data?: unknown } })?.response
  if (response?.status !== 409) return false
  const body = response.data as { error?: { code?: string; message?: string } } | undefined
  return body?.error?.code === 'state_conflict' && /reload is already in progress/i.test(body.error.message ?? '')
}

const PROVIDER_REFRESH_WAIT = 2 * 60 * 1000
const PROVIDER_REFRESH_POLL = 1500

// A dae subscription refresh is a full reload, and every reload refetches all
// subscriptions. So concurrent refreshes (Update all) share one request, and a
// 409 from a reload already running is waited out instead of surfacing as an
// error: dae queues one reload at a time.
let providerRefreshInFlight: Promise<void> | null = null

const refreshProviderCoalesced = (providerId: string) => {
  if (providerRefreshInFlight) return providerRefreshInFlight
  const run = async () => {
    const deadline = Date.now() + PROVIDER_REFRESH_WAIT
    for (;;) {
      try {
        await refreshDaeProviderAPI(providerId)
        return
      } catch (error) {
        if (!isReloadInProgress(error) || Date.now() > deadline) throw error
        await sleep(PROVIDER_REFRESH_POLL)
      }
    }
  }
  providerRefreshInFlight = run().finally(() => {
    providerRefreshInFlight = null
  })
  return providerRefreshInFlight
}

const unsupported = (feature: string) => Promise.reject(new Error(`dae: ${feature} unsupported`))

const toNumber = (value: string | number | null | undefined) => {
  const parsed = typeof value === 'string' ? Number(value) : value

  return Number.isFinite(parsed) ? (parsed as number) : 0
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const POLICY_TYPE: Record<string, string> = {
  selector: 'Selector',
  urltest: 'URLTest',
  loadbalance: 'LoadBalance',
  fallback: 'Fallback',
  random: 'LoadBalance',
  score: 'URLTest',
  fixed: 'Selector',
}

const DNS_RECORD_TYPE: Record<string, number> = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  SVCB: 64,
  HTTPS: 65,
  CAA: 257,
}

const nameById = new Map<string, string>()

const assignNames = (entities: { id: string; name: string }[]) => {
  const counts = new Map<string, number>()
  const taken = new Set<string>()

  nameById.clear()

  for (const entity of entities) {
    const base = entity.name || entity.id
    let seen = counts.get(base) ?? 0
    let name = base

    while (taken.has(name)) name = `${base} (${++seen + 1})`

    counts.set(base, seen)
    taken.add(name)
    nameById.set(entity.id, name)
  }
}

const displayName = (id: string) => nameById.get(id) ?? id

// dae reports one observation per transport/family. The first tcp row can be
// an unavailable IPv6 sample while IPv4 is healthy, so rank the rows: healthy
// tcp over IPv4 first, then any healthy tcp, then any tcp, then anything; the
// newest observation wins among rows of the same rank.
const healthRank = (item: DaeHealthObservation) => {
  const tcp = item.transport === 'tcp'
  const healthy = item.state === 'healthy'

  if (tcp && healthy && item.ip_version === 'ipv4') return 0
  if (tcp && healthy) return 1
  if (tcp) return 2
  return 3
}

const observedAt = (item: DaeHealthObservation) => {
  const time = new Date(item.observed_at).getTime()

  return Number.isFinite(time) ? time : 0
}

const pickHealth = (health: DaeHealthObservation[]) => {
  let best: DaeHealthObservation | undefined
  let bestRank = Infinity

  for (const item of health) {
    const rank = healthRank(item)

    if (rank < bestRank || (rank === bestRank && best && observedAt(item) > observedAt(best))) {
      best = item
      bestRank = rank
    }
  }

  return best
}

const toHistory = (health: DaeHealthObservation[]): History => {
  const observation = pickHealth(health)

  if (!observation) return []

  return [
    {
      time: observation.observed_at,
      delay: observation.state === 'healthy' ? Math.round(observation.latency_ms ?? 0) : 0,
    },
  ]
}

// On-demand probes answer with health_updated=false, so dae's own health
// never reflects them, and select/fixed groups run no background checks at
// all. Keep the newest probe result per node and let it stand in for (or
// supersede) the engine's health sample, so a latency test is not thrown away
// by the fetchProxies() that follows it.
const probeHistory = new Map<string, History[number]>()

// Probe results are also kept in localStorage per backend, so a reload does
// not lose the latency a recent test measured. Entries older than
// PROBE_CACHE_TTL are dropped when loading and saving.
const PROBE_CACHE_TTL = 30 * 60 * 1000
const PROBE_CACHE_PREFIX = 'cache/dae-probe-history/'

const probeCacheKey = () => {
  const uuid = activeBackend.value?.uuid

  return uuid ? PROBE_CACHE_PREFIX + uuid : ''
}

const isFreshProbe = (probe: History[number] | undefined, now: number) => {
  if (!probe || typeof probe.time !== 'string' || typeof probe.delay !== 'number') return false

  const time = new Date(probe.time).getTime()

  return Number.isFinite(time) && now - time < PROBE_CACHE_TTL
}

const loadProbeHistory = () => {
  const key = probeCacheKey()

  if (!key) return

  try {
    const raw = localStorage.getItem(key)

    if (!raw) return

    const cached = JSON.parse(raw) as Record<string, History[number]>
    const now = Date.now()

    for (const [id, probe] of Object.entries(cached ?? {})) {
      if (isFreshProbe(probe, now)) probeHistory.set(id, { time: probe.time, delay: probe.delay })
    }
  } catch {
    // A corrupt cache only costs the cached latencies.
  }
}

const saveProbeHistory = () => {
  const key = probeCacheKey()

  if (!key) return

  const now = Date.now()
  const fresh: Record<string, History[number]> = {}

  for (const [id, probe] of probeHistory) {
    if (isFreshProbe(probe, now)) fresh[id] = probe
  }

  try {
    if (Object.keys(fresh).length) {
      localStorage.setItem(key, JSON.stringify(fresh))
    } else {
      localStorage.removeItem(key)
    }
  } catch {
    // Storage full or unavailable: keep the in-memory results only.
  }
}

const withProbe = (id: string, history: History): History => {
  const probe = probeHistory.get(id)

  if (!probe) return history

  const engine = history[history.length - 1]

  if (engine && new Date(engine.time).getTime() >= new Date(probe.time).getTime()) {
    return history
  }

  return [...history, probe]
}

const nodeToProxy = (node: DaeNode): Proxy => ({
  id: node.id,
  name: displayName(node.id),
  type: node.protocol || 'Unknown',
  history: withProbe(node.id, toHistory(node.health)),
  extra: {},
  now: '',
  icon: '',
})

const groupToProxy = (group: DaeGroup): Proxy => {
  const selection = group.runtime.selection.tcp ?? group.runtime.selection.udp

  return {
    id: group.id,
    name: displayName(group.id),
    type: POLICY_TYPE[group.policy.kind] ?? 'Selector',
    history: toHistory(group.runtime.health),
    extra: {},
    all: group.members.map((member) => displayName(member.id)),
    now: selection ? displayName(selection.member_id) : '',
    icon: group.icon || '',
    testUrl: group.config.check_url || undefined,
    selectable: group.capabilities.can_select,
  }
}

const PROVIDER_VEHICLE: Record<string, ProxyProvider['vehicleType']> = {
  subscription: 'HTTP',
  inline: 'Inline',
  file: 'File',
}

const providerToProxyProvider = (provider: DaeProvider, nodes: DaeNode[]): ProxyProvider => ({
  id: provider.id,
  name: provider.name,
  proxies: nodes.filter((node) => node.provider_id === provider.id).map(nodeToProxy),
  testUrl: '',
  updatedAt: provider.updated_at || '',
  vehicleType: PROVIDER_VEHICLE[provider.kind] ?? 'File',
  subscriptionInfo: provider.traffic
    ? {
        Upload: toNumber(provider.traffic.upload_bytes),
        Download: toNumber(provider.traffic.download_bytes),
        Total: toNumber(provider.traffic.total_bytes),
        Expire: provider.expires_at
          ? Math.floor(new Date(provider.expires_at).getTime() / 1000)
          : 0,
      }
    : undefined,
})

const PAGE_SIZE = 1000
const PAGE_WALK_ATTEMPTS = 3
const SNAPSHOT_EXPIRED = 410

const fetchAllPages = async <P extends { next_cursor: string | null }, T>(
  fetchPage: (params: { limit: number; cursor?: string }) => Promise<P>,
  pick: (page: P) => T[],
) => {
  for (let attempt = 1; ; attempt++) {
    const items: T[] = []
    let cursor: string | undefined

    try {
      do {
        const page = await fetchPage({ limit: PAGE_SIZE, cursor })

        items.push(...pick(page))
        cursor = page.next_cursor ?? undefined
      } while (cursor)

      return items
    } catch (e) {
      const expired = axios.isAxiosError(e) && e.response?.status === SNAPSHOT_EXPIRED

      if (!expired || !cursor || attempt >= PAGE_WALK_ATTEMPTS) throw e
    }
  }
}

const fetchAllNodes = () => fetchAllPages(fetchDaeNodesAPI, (page) => page.nodes)

const fetchAllProviders = () => fetchAllPages(fetchDaeProvidersAPI, (page) => page.providers)

export const daeGroupDetails = shallowRef<DaeGroup[]>([])
export const daeNodeList = shallowRef<DaeNode[]>([])
export const daeProviderList = shallowRef<DaeProvider[]>([])

const fetchProxies = async (): Promise<ProxiesPayload> => {
  const [summaries, nodes, providers] = await Promise.all([
    fetchDaeGroupsAPI(),
    fetchAllNodes(),
    fetchAllProviders().catch(() => [] as DaeProvider[]),
  ])

  const groups = await Promise.all(summaries.map((summary) => fetchDaeGroupAPI(summary.id)))

  assignNames([...groups, ...nodes])

  daeGroupDetails.value = groups
  daeNodeList.value = nodes
  daeProviderList.value = providers

  const proxies: Record<string, Proxy> = {}

  for (const node of nodes) {
    proxies[displayName(node.id)] = nodeToProxy(node)
  }
  for (const group of groups) {
    proxies[displayName(group.id)] = groupToProxy(group)
  }

  return {
    proxies,
    providers: providers.map((provider) => providerToProxyProvider(provider, nodes)),
  }
}

const PROBE_WINDOW = 60000
const PROBE_QUOTA = 25
const PROBE_CONCURRENCY = 3
const PROBE_RETRY_LIMIT = 8
const PROBE_DEADLINE = 180000

const probeLimit = pLimit(PROBE_CONCURRENCY)
const probeStamps: number[] = []

const awaitProbeQuota = async () => {
  for (;;) {
    const now = Date.now()

    while (probeStamps.length && now - probeStamps[0] > PROBE_WINDOW) probeStamps.shift()

    if (probeStamps.length < PROBE_QUOTA) {
      probeStamps.push(now)
      return
    }

    await sleep(PROBE_WINDOW - (now - probeStamps[0]) + 50)
  }
}

const retryAfterMs = (error: unknown) => {
  if (!axios.isAxiosError(error)) return 0

  const status = error.response?.status

  if (status !== 429 && status !== 503) return 0

  const header = Number(error.response?.headers?.['retry-after'])

  return Number.isFinite(header) && header > 0 ? header * 1000 : 1000
}

const runProbe = (payload: DaeProbeRequest) =>
  probeLimit(async () => {
    const deadline = Date.now() + PROBE_DEADLINE
    let attempt = 0

    for (;;) {
      await awaitProbeQuota()

      try {
        const operation = await waitForDaeOperation(await createDaeProbeAPI(payload))

        return operation.result as unknown as DaeProbeResult
      } catch (e) {
        const wait = retryAfterMs(e)

        if (!wait || attempt >= PROBE_RETRY_LIMIT || Date.now() + wait > deadline) throw e

        attempt++
        await sleep(wait)
      }
    }
  })

// With ip_version "any" dae answers one row per family for each member. A
// member counts as reachable when any family answered; IPv4 wins the latency
// when both did, since the later IPv6 row used to overwrite a healthy IPv4 one.
const latenciesOf = (result: DaeProbeResult) => {
  const best = new Map<string, { delay: number; ipv4: boolean; time: string }>()

  for (const item of result.results) {
    const delay = item.state === 'healthy' ? Math.round(item.latency_ms ?? 0) : 0
    const ipv4 = item.ip_version === 'ipv4'
    const current = best.get(item.member_id)

    if (!current || (current.delay === 0 && delay > 0) || (delay > 0 && ipv4 && !current.ipv4)) {
      best.set(item.member_id, { delay, ipv4, time: item.observed_at })
    }
  }

  return best
}

const rememberProbes = (latencies: ReturnType<typeof latenciesOf>, url?: string) => {
  // The IPv6 reachability test only feeds the IPv6 badge, not the latency.
  if (url === IPV6_TEST_URL) return

  for (const [id, { delay, time }] of latencies) {
    probeHistory.set(id, { time: time || new Date().toISOString(), delay })
  }

  saveProbeHistory()
}

const latencyOf = (latencies: ReturnType<typeof latenciesOf>, memberId: string) =>
  latencies.get(memberId)?.delay ?? 0

const ipVersionFor = (url?: string): DaeProbeRequest['ip_version'] =>
  url === IPV6_TEST_URL ? 'ipv6' : 'any'

const idOf = (name: string) => proxyMap.value[name]?.id

const testNode = async (name: string, url?: string) => {
  const nodeId = idOf(name)

  if (!nodeId) throw new Error(`dae: unknown node ${name}`)

  const result = await runProbe({
    target: { type: 'node', node_id: nodeId },
    kind: 'http',
    transport: ['tcp'],
    ip_version: ipVersionFor(url),
    warmth: 'cold',
  })

  const latencies = latenciesOf(result)

  rememberProbes(latencies, url)

  return latencyOf(latencies, nodeId)
}

const testGroup = async (name: string, url?: string) => {
  const groupId = idOf(name)

  if (!groupId) throw new Error(`dae: unknown group ${name}`)

  const result = await runProbe({
    target: { type: 'group', group_id: groupId },
    kind: 'http',
    transport: ['tcp'],
    ip_version: ipVersionFor(url),
    members: 'leaves',
    warmth: 'cold',
  })

  const best = latenciesOf(result)

  rememberProbes(best, url)

  const latencies: Record<string, number> = {}

  for (const [memberId, { delay }] of best) {
    const memberName = nameById.get(memberId)

    if (!memberName) continue

    latencies[memberName] = delay
  }

  return latencies
}

const fetchRuleProviders = async (): Promise<RuleProvider[]> => {
  try {
    const { providers } = await fetchDaeRuleProvidersAPI()

    return providers.map((provider) => ({
      name: provider.name,
      behavior: provider.behavior,
      format: provider.format,
      ruleCount: provider.rule_count,
      type: 'Rule',
      updatedAt: provider.updated_at ?? '',
      vehicleType: provider.kind === 'url' ? 'HTTP' : 'File',
    }))
  } catch {
    return []
  }
}

const fetchRules = async (): Promise<RulesPayload> => {
  const [{ rules }, providers] = await Promise.all([fetchDaeRulesAPI(), fetchRuleProviders()])

  return {
    rules: rules.map((rule) => ({
      type: rule.kind === 'fallback' ? 'fallback' : rule.must ? 'must' : '',
      payload: rule.expression,
      proxy: rule.outbound,
      size: typeof rule.size === 'number' ? rule.size : -1,
      uuid: '',
      index: rule.index,
    })),
    providers,
  }
}

const splitAddress = (address?: string): [string, string] => {
  if (!address) return ['', '']

  const bracket = address.lastIndexOf(']')

  if (bracket !== -1) {
    return [address.slice(1, bracket), address.slice(bracket + 2)]
  }

  const colon = address.lastIndexOf(':')

  return colon === -1 ? [address, ''] : [address.slice(0, colon), address.slice(colon + 1)]
}

const toChainNames = (connection: DaeConnection) => {
  if (!connection.chain.length) {
    return connection.outbound ? [connection.outbound] : []
  }

  return connection.chain.map(displayName).reverse()
}

const toRawConnection = (
  connection: DaeConnection,
  network: 'tcp' | 'udp',
): DaeConnectionRawMessage => {
  const [destination, destinationPort] = splitAddress(connection.dst)

  return {
    id: connection.id,
    daeRaw: connection,
    network,
    download: toNumber(connection.download_bytes),
    upload: toNumber(connection.upload_bytes),
    chains: toChainNames(connection),
    rule: connection.rule_expression || '',
    rulePayload: connection.rule_expression || '',
    start: connection.started_at || new Date().toISOString(),
    source: connection.src || '',
    destination,
    destinationPort,
    host: connection.domain || destination,
    process: connection.pname || '-',
  }
}

const asDae = (connection: Connection) => connection as DaeConnectionRawMessage

const accessor: ConnectionAccessor = {
  chains: (connection) => asDae(connection).chains,
  download: (connection) => asDae(connection).download,
  upload: (connection) => asDae(connection).upload,
  start: (connection) => asDae(connection).start,
  rule: (connection) => asDae(connection).rule || '-',
  rulePayload: (connection) => asDae(connection).rulePayload,
  sourceIP: (connection) => splitAddress(asDae(connection).source)[0],
  sourcePort: (connection) => splitAddress(asDae(connection).source)[1],
  network: (connection) => asDae(connection).network,
  networkType: (connection) => {
    const dae = asDae(connection)

    return `${dae.daeRaw.ingress || dae.daeRaw.state} | ${dae.network}`
  },
  hostname: (connection) => asDae(connection).host,
  host: (connection) => {
    const dae = asDae(connection)
    const host = dae.host

    if (host.includes(':')) return `[${host}]:${dae.destinationPort}`

    return dae.destinationPort ? `${host}:${dae.destinationPort}` : host
  },
  process: (connection) => asDae(connection).process,
  destination: (connection) => asDae(connection).destination,
  inboundUser: (connection) => asDae(connection).daeRaw.ingress || '-',
  sniffHost: (connection) => asDae(connection).daeRaw.domain || '',
  remoteAddress: (connection) => asDae(connection).daeRaw.dst || '',
  isDirect: (connection) => asDae(connection).daeRaw.outbound === 'direct',
  smartBlock: () => undefined,
}

const POLL_INTERVAL = 1000

const poll = <T>(request: () => Promise<T>, interval = POLL_INTERVAL): Stream<T> => {
  const data = shallowRef<T>()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const tick = async () => {
    try {
      const next = await request()

      if (!stopped) data.value = next
    } catch {}

    if (!stopped) timer = setTimeout(tick, interval)
  }

  tick()

  return {
    data,
    close: () => {
      stopped = true
      clearTimeout(timer)
    },
  }
}

export const runtimeSample = shallowRef<DaeRuntime>()

let runtimeSubscribers = 0
let runtimeGeneration = 0
let runtimeTimer: ReturnType<typeof setTimeout> | undefined

export const acquireRuntime = () => {
  if (++runtimeSubscribers === 1) {
    const generation = ++runtimeGeneration
    const tick = async () => {
      try {
        const runtime = await fetchDaeRuntimeAPI()

        if (generation === runtimeGeneration) runtimeSample.value = runtime
      } catch {}

      if (generation === runtimeGeneration) runtimeTimer = setTimeout(tick, POLL_INTERVAL)
    }

    tick()
  }

  let released = false

  return () => {
    if (released) return

    released = true

    if (--runtimeSubscribers === 0) {
      runtimeGeneration++
      clearTimeout(runtimeTimer)
      runtimeTimer = undefined
    }
  }
}

const CONNECTIONS_LIMIT = 1000
const FLOWS_LIMIT = 200
const TERMINAL_FLOW_STATES = new Set(['closed', 'blocked', 'failed'])

const session = {
  truncatedNotified: false,
  flowsAvailable: true,
  flowsFetchedAt: 0,
}

const flowToRawConnection = (flow: DaeFlowSummary): DaeConnectionRawMessage => {
  const input = flow.input ?? {}

  return toRawConnection(
    {
      id: flow.connection_id || flow.id,
      flow_id: flow.id,
      pname: flow.pname,
      state: flow.state,
      src: input.src,
      dst: input.dst,
      domain: input.domain ?? null,
      outbound: flow.outbound,
      chain: flow.chain,
      chain_source: flow.chain_source,
      rule_id: flow.rule_id,
      rule_expression: flow.rule_expression,
      rule_source: flow.rule_source,
      ingress: null,
      domain_source: flow.domain_source,
      started_at: flow.started_at,
      observed_by: flow.observed_by,
      upload_bytes: null,
      download_bytes: null,
      upload_bytes_per_second: null,
      download_bytes_per_second: null,
    },
    flow.network,
  )
}

const FLOWS_INTERVAL = 5000

const fetchTerminalFlows = async (live: Set<string>) => {
  if (!session.flowsAvailable || Date.now() - session.flowsFetchedAt < FLOWS_INTERVAL) return []

  session.flowsFetchedAt = Date.now()

  try {
    const { flows } = await fetchDaeFlowsAPI({ limit: FLOWS_LIMIT, detail: 'full' })

    return flows
      .filter((flow) => TERMINAL_FLOW_STATES.has(flow.state))
      .filter((flow) => !flow.connection_id || !live.has(flow.connection_id))
      .map(flowToRawConnection)
  } catch {
    session.flowsAvailable = false
    return []
  }
}

const subscribeConnections = (): Stream<ConnectionsPayload> => {
  const release = acquireRuntime()
  const stream = poll<ConnectionsPayload>(async () => {
    const connections = await fetchDaeConnectionsAPI({ limit: CONNECTIONS_LIMIT })

    if (connections.truncated && !session.truncatedNotified) {
      session.truncatedNotified = true
      showNotification({
        content: 'daeConnectionsTruncated',
        params: {
          limit: String(CONNECTIONS_LIMIT),
          total: String(connections.total_tcp + connections.total_udp),
        },
        type: 'alert-warning',
      })
    }
    if (!connections.truncated) {
      session.truncatedNotified = false
    }

    const active = [
      ...connections.tcp.map((item) => toRawConnection(item, 'tcp')),
      ...connections.udp.map((item) => toRawConnection(item, 'udp')),
    ]
    const traffic = runtimeSample.value?.traffic

    return {
      connections: active,
      closed: await fetchTerminalFlows(new Set(active.map((item) => item.id))),
      downloadTotal: traffic ? toNumber(traffic.bytes.download) : undefined,
      uploadTotal: traffic ? toNumber(traffic.bytes.upload) : undefined,
    }
  })

  return {
    data: stream.data,
    close: () => {
      stream.close()
      release()
    },
  }
}

const subscribeTraffic = (): Stream<TrafficSample> => {
  const data = shallowRef<TrafficSample>()
  const release = acquireRuntime()
  const stop = watch(
    runtimeSample,
    (runtime) => {
      if (!runtime) return

      data.value = {
        down: toNumber(runtime.traffic.rates?.download_bytes_per_second),
        up: toNumber(runtime.traffic.rates?.upload_bytes_per_second),
        downTotal: toNumber(runtime.traffic.bytes.download),
        upTotal: toNumber(runtime.traffic.bytes.upload),
      }
    },
    { immediate: true },
  )

  return {
    data,
    close: () => {
      stop()
      release()
    },
  }
}

const LOG_LEVEL_TO_DAE: Record<string, string> = {
  [LOG_LEVEL.Trace]: 'trace',
  [LOG_LEVEL.Debug]: 'debug',
  [LOG_LEVEL.Info]: 'info',
  [LOG_LEVEL.Warning]: 'warn',
  [LOG_LEVEL.Error]: 'error',
}

const DAE_TO_LOG_LEVEL: Record<string, LOG_LEVEL> = {
  trace: LOG_LEVEL.Trace,
  debug: LOG_LEVEL.Debug,
  info: LOG_LEVEL.Info,
  warn: LOG_LEVEL.Warning,
  error: LOG_LEVEL.Error,
}

const toDnsQuery = (domain: string, results: DaeDnsQueryResult[]): DNSQuery => ({
  AD: false,
  CD: false,
  RA: false,
  RD: true,
  TC: false,
  status: results.every((result) => result.status === 'NOERROR') ? 0 : 2,
  Question: results.map((result) => ({
    Name: result.question.name || domain,
    Qtype: DNS_RECORD_TYPE[result.question.type] ?? 0,
    Qclass: 1,
  })),
  Answer: results.flatMap(
    (result) =>
      result.answers?.map((answer) => ({
        TTL: answer.ttl,
        data: answer.data,
        name: answer.name,
        type: DNS_RECORD_TYPE[answer.type] ?? 0,
      })) ?? [],
  ),
})

const historyAt = (sample: { sampled_at: string }) => new Date(sample.sampled_at).getTime()

const fetchHistory = async (): Promise<MetricsHistory> => {
  const [traffic, memory] = await Promise.all([
    fetchDaeTrafficHistoryAPI(),
    fetchDaeMemoryHistoryAPI(),
  ])

  return {
    download: traffic.samples.map((sample) => ({
      at: historyAt(sample),
      value: toNumber(sample.download_bytes_per_second),
    })),
    upload: traffic.samples.map((sample) => ({
      at: historyAt(sample),
      value: toNumber(sample.upload_bytes_per_second),
    })),
    connections: traffic.samples.map((sample) => ({
      at: historyAt(sample),
      value: sample.connections ?? 0,
    })),
    memory: memory.samples.map((sample) => ({
      at: historyAt(sample),
      value: toNumber(sample.rss_bytes ?? sample.cgroup_current_bytes),
    })),
  }
}

const resetSession = () => {
  session.truncatedNotified = false
  session.flowsAvailable = true
  session.flowsFetchedAt = 0
  probeStamps.length = 0
  nameById.clear()
  probeHistory.clear()
  loadProbeHistory()
  runtimeSample.value = undefined
  daeGroupDetails.value = []
  daeNodeList.value = []
  daeProviderList.value = []
}

export const daeDriver: Driver = {
  type: 'dae',

  reset: resetSession,

  system: {
    probe: (backend, timeout, signal, authenticate) =>
      probeDaeChannel(backend, timeout, signal, authenticate),
    fetchVersion: async () => {
      const { engine } = await fetchDaeVersionAPI()

      return `${engine.name} ${engine.version}`
    },
    // dae has a single release channel, so the requested channel is ignored.
    upgradeCore: async () => {
      await upgradeDaeCoreAPI()
    },
    checkCoreUpdate: async () => {
      const status = await fetchDaeCoreUpgradeAPI()

      return {
        available: status.update_available === true,
        current: status.current || '',
        latest: status.latest || '',
      }
    },
    restartCore: () => unsupported('restartCore'),
    upgradeUI: async () => {
      // dae runs one UI upgrade at a time and answers 409 state_conflict to any
      // other caller (the silent auto-upgrade, another tab). Wait for that run
      // to finish instead of failing: keep asking until dae takes our request.
      const deadline = Date.now() + UI_UPGRADE_WAIT
      for (;;) {
        try {
          await upgradeDaeUIAPI()
          return
        } catch (error) {
          if (!isUIUpgradeRunning(error) || Date.now() > deadline) throw error
          await new Promise((resolve) => setTimeout(resolve, UI_UPGRADE_POLL))
        }
      }
    },
    getStorage: () => unsupported('getStorage'),
    setStorage: () => unsupported('setStorage'),
    deleteStorage: () => unsupported('deleteStorage'),
  },

  metrics: {
    traffic: subscribeTraffic,
    memory: () =>
      poll<MemorySample>(async () => {
        const memory = await fetchDaeRuntimeMemoryAPI()

        return {
          inuse: toNumber(memory.process?.rss_bytes ?? memory.cgroup?.current_bytes),
        }
      }),
    history: fetchHistory,
    fetchRuntimeStats: async () => {
      const { outbounds } = await fetchDaeRuntimeOutboundsAPI()

      return {
        outbounds: outbounds.map((outbound) => ({
          name: outbound.kind === 'builtin' ? outbound.name : `${outbound.name} (${outbound.kind})`,
          totalConns: toNumber(outbound.total_connections),
          activeConns: outbound.active_connections,
          upload: toNumber(outbound.upload_bytes),
          download: toNumber(outbound.download_bytes),
          errors: toNumber(outbound.errors),
        })),
      }
    },
  },

  events: {
    subscribe: (onEvent) => {
      const source = createDaeEventSource('/events', {}, (event, payload) => {
        let data: unknown = undefined

        try {
          data = JSON.parse(payload)
        } catch {}

        onEvent(event, data)
      })

      return { close: source.close }
    },
  },

  proxies: {
    fetch: fetchProxies,
    select: async (group, name) => {
      const groupId = idOf(group)
      const memberId = idOf(name)

      if (!groupId || !memberId) throw new Error(`dae: unknown selection ${group}/${name}`)

      await selectDaeGroupMemberAPI(groupId, memberId)
    },
    clearFixed: () => Promise.resolve(),
    testNode: (name, url) => testNode(name, url),
    testProviderNode: (_provider, name, url) => testNode(name, url),
    testGroup: (group, url) => testGroup(group, url),
    updateProvider: async (name) => {
      const providerId = proxyProviederList.value.find((provider) => provider.name === name)?.id

      if (!providerId) throw new Error(`dae: unknown provider ${name}`)

      await refreshProviderCoalesced(providerId)
    },
    healthCheckProvider: () => unsupported('healthCheckProvider'),
    fetchSmartWeights: () => Promise.resolve({}),
    flushSmartWeights: () => unsupported('flushSmartWeights'),
  },

  rules: {
    fetch: fetchRules,
    updateProvider: async (name) => {
      await refreshDaeRuleProviderAPI(name)
    },
    toggleDisabled: () => unsupported('toggleRuleDisabled'),
  },

  config: {
    fetch: async () => ({
      port: 0,
      'socks-port': 0,
      'redir-port': 0,
      'tproxy-port': 0,
      'mixed-port': 0,
      'allow-lan': false,
      'bind-address': '',
      mode: '',
      'mode-list': [],
      modes: [],
      'log-level': '',
      ipv6: false,
      tun: { enable: false },
    }),
    patch: () => unsupported('patchConfig'),
    reload: async () => {
      await startDaeReloadAPI()
    },
    load: () => unsupported('loadConfig'),
    updateGeoData: async () => {
      await updateDaeGeoDataAPI()
    },
    flushFakeIP: () => unsupported('flushFakeIP'),
    flushDNSCache: async () => {
      await flushDaeDnsCacheAPI()
    },
    queryDNS: async (params) => {
      const { results } = await queryDaeDnsAPI({ domain: params.name, type: [params.type] })

      return toDnsQuery(params.name, results)
    },
  },

  logs: {
    subscribe: (level, onBatch) => {
      const source = createDaeEventSource(
        '/logs',
        { level: LOG_LEVEL_TO_DAE[level] ?? 'info' },
        (event, payload) => {
          if (event !== 'log') return

          try {
            const record = JSON.parse(payload) as DaeLogRecord

            onBatch([
              {
                type: DAE_TO_LOG_LEVEL[record.level] ?? LOG_LEVEL.Info,
                payload: record.target ? `[${record.target}] ${record.message}` : record.message,
              },
            ])
          } catch {}
        },
      )

      return { close: source.close }
    },
  },

  connections: {
    accessor,
    subscribe: subscribeConnections,
    disconnect: async (id) => {
      await closeDaeConnectionAPI(id)
    },
    disconnectAll: async (filter) => {
      await closeDaeConnectionsAPI(filter)
    },
    block: () => unsupported('blockConnection'),
  },
}
