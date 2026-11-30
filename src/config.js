/**
 * Row-config normalization for the MCP bridge.
 *
 * The plugin deliberately does not export a Cordis `Config` schema: importing
 * `@deepseek-ai/schemastery` would add a peer the profile has to resolve, and
 * this plugin keeps zero `@deepseek-ai/*` dependencies by design. The Loader
 * hands the row's `config` object to `apply()`, so validation happens here and
 * never throws: an unusable value falls back to its default and produces a
 * human-readable warning that the Host logs once at activation.
 *
 * @module @local/dsh-mcp-bridge/src/config
 */

/** Interaction modes an MCP caller can bind per root session. */
export const INTERACTION_MODES = Object.freeze(['auto', 'mcp', 'ui', 'auto-approve'])

/** Loopback hostnames the bridge accepts for its own bind address. */
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', '::1', 'localhost'])

export const DEFAULT_CONFIG = Object.freeze({
  /** Loopback TCP port; `0` asks the OS for a free port. */
  port: 19830,
  /** Bind address. Only loopback values are accepted; anything else falls back. */
  host: '127.0.0.1',
  /** Explicit bearer token. Omitted means "reuse the persisted one, else mint". */
  token: undefined,
  /** Mode used for root sessions without a per-session binding. */
  interactionMode: 'auto',
  /** Upper bound for a single `dsh_send_message`/`dsh_wait_session` wait. */
  maxWaitMs: 10 * 60 * 1000,
  /** Default wait when the caller does not pass `timeoutMs`. */
  defaultWaitMs: 30 * 1000,
  /** Absolute discovery-file path; `undefined` resolves to `$DSH_HOME/mcp-bridge.json`. */
  discoveryPath: undefined,
  /** Absolute state-file path for per-session modes, reuse keys and lifecycle tracking. */
  statePath: undefined,
  /** Idle age after which an ephemeral session is auto-archived (15 minutes). */
  ephemeralIdleArchiveMs: 15 * 60 * 1000,
  /** How often the ephemeral sweeper runs (1 minute); `0` disables the timer. */
  ephemeralSweepIntervalMs: 60 * 1000,
  /** Maximum tracked ephemeral sessions; the oldest idle ones are archived first. */
  maxEphemeralSessions: 50,
  /**
   * Whether a session created with neither `reuseKey` nor `ephemeral` is
   * tracked as ephemeral anyway and auto-archived when idle.
   *
   * This is the server-side fallback of the session hygiene rule: an external
   * agent that forgets to declare intent still cannot grow the session list
   * without bound. `false` restores the old "create a plain session" default.
   */
  defaultEphemeral: true,
  /**
   * Extra operator guidance appended to the MCP `initialize` instructions.
   * Bounded to 4096 characters; also exposed by `dsh_list_capabilities` as
   * `callerGuidelines`.
   */
  customInstructions: undefined,
  /** Whether subagent tools are advertised. */
  exposeSubagents: true,
  /**
   * Whether the optional `zcodeWorkflow` tools are advertised.
   *
   * - `'auto'` — only when @local/dsh-workflow-zcode provides the service;
   * - `true` — always, so a forced profile gets a clear SERVICE_UNAVAILABLE
   *   instead of silently missing tools;
   * - `false` — never.
   */
  exposeZcodeTools: 'auto',
})

const MIN_WAIT_MS = 1000
const MAX_WAIT_MS = 60 * 60 * 1000

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readInt(raw, key, { min, max, fallback, warnings }) {
  const value = raw[key]
  if (value === undefined) return fallback
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number) || !Number.isInteger(number)) {
    warnings.push(`config.${key}: expected an integer, using default ${fallback}`)
    return fallback
  }
  if (number < min || number > max) {
    warnings.push(`config.${key}: ${number} is outside ${min}..${max}, using default ${fallback}`)
    return fallback
  }
  return number
}

function readString(raw, key, { fallback, warnings, allowed }) {
  const value = raw[key]
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value.trim() === '') {
    warnings.push(`config.${key}: expected a non-empty string, using default ${String(fallback)}`)
    return fallback
  }
  const trimmed = value.trim()
  if (allowed !== undefined && !allowed.includes(trimmed)) {
    warnings.push(`config.${key}: ${JSON.stringify(trimmed)} is not one of ${allowed.join(', ')}, using default ${String(fallback)}`)
    return fallback
  }
  return trimmed
}

function readBoolean(raw, key, { fallback, warnings }) {
  const value = raw[key]
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    warnings.push(`config.${key}: expected a boolean, using default ${String(fallback)}`)
    return fallback
  }
  return value
}

/** Hard ceiling for {@link DEFAULT_CONFIG.customInstructions}. */
const MAX_CUSTOM_INSTRUCTIONS = 4096

/**
 * Read the optional operator instructions, as one string or a list of lines.
 *
 * Never throws: a bad type is ignored with a warning, blank text means "not
 * configured", and over-long text is truncated instead of rejected so a
 * slightly too chatty operator still gets their guidance injected.
 *
 * @param {object} raw - the Loader row config.
 * @param {string} key - config key to read (`customInstructions`).
 * @param {{warnings: string[]}} options - diagnostics sink.
 * @returns {string | undefined} trimmed, bounded instructions, or undefined.
 */
function readCustomInstructions(raw, key, { warnings }) {
  const value = raw[key]
  if (value === undefined) return undefined
  let text
  if (typeof value === 'string') {
    text = value
  } else if (Array.isArray(value)) {
    if (!value.every((line) => typeof line === 'string')) {
      warnings.push(`config.${key}: expected a string or an array of strings, ignoring it`)
      return undefined
    }
    text = value.join('\n')
  } else {
    warnings.push(`config.${key}: expected a string or an array of strings, ignoring it`)
    return undefined
  }
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > MAX_CUSTOM_INSTRUCTIONS) {
    warnings.push(`config.${key}: ${trimmed.length} characters exceeds ${MAX_CUSTOM_INSTRUCTIONS}, truncating to ${MAX_CUSTOM_INSTRUCTIONS}`)
    return trimmed.slice(0, MAX_CUSTOM_INSTRUCTIONS)
  }
  return trimmed
}

/**
 * Validate one row config and fill defaults.
 *
 * @param {unknown} raw - the Loader row's `config` value.
 * @returns {{config: typeof DEFAULT_CONFIG, warnings: string[]}} normalized config and diagnostics.
 */
export function normalizeConfig(raw) {
  const warnings = []
  if (raw !== undefined && !isPlainObject(raw)) {
    warnings.push('config: expected an object; every setting uses its default')
    raw = {}
  }
  const source = raw ?? {}

  const port = readInt(source, 'port', { min: 0, max: 65535, fallback: DEFAULT_CONFIG.port, warnings })

  let host = readString(source, 'host', { fallback: DEFAULT_CONFIG.host, warnings })
  if (!LOOPBACK_HOSTS.includes(host)) {
    warnings.push(`config.host: ${JSON.stringify(host)} is not loopback; binding 127.0.0.1 instead`)
    host = '127.0.0.1'
  }
  if (host === 'localhost' || host === '::1') host = '127.0.0.1'

  const interactionMode = readString(source, 'interactionMode', {
    fallback: DEFAULT_CONFIG.interactionMode,
    warnings,
    allowed: INTERACTION_MODES,
  })

  const maxWaitMs = readInt(source, 'maxWaitMs', { min: MIN_WAIT_MS, max: MAX_WAIT_MS, fallback: DEFAULT_CONFIG.maxWaitMs, warnings })
  const defaultWaitMs = readInt(source, 'defaultWaitMs', { min: MIN_WAIT_MS, max: MAX_WAIT_MS, fallback: DEFAULT_CONFIG.defaultWaitMs, warnings })

  let token
  if (source.token !== undefined) {
    if (typeof source.token !== 'string' || !/^[0-9a-fA-F]{16,}$/.test(source.token.trim())) {
      warnings.push('config.token: expected a hex string of at least 16 characters; a generated token is used instead')
    } else {
      token = source.token.trim()
    }
  }

  const discoveryPath = typeof source.discoveryPath === 'string' && source.discoveryPath.trim() !== ''
    ? source.discoveryPath.trim()
    : undefined
  const statePath = typeof source.statePath === 'string' && source.statePath.trim() !== ''
    ? source.statePath.trim()
    : undefined
  const ephemeralIdleArchiveMs = readInt(source, 'ephemeralIdleArchiveMs', {
    min: 0,
    max: 7 * 24 * 60 * 60 * 1000,
    fallback: DEFAULT_CONFIG.ephemeralIdleArchiveMs,
    warnings,
  })
  const ephemeralSweepIntervalMs = readInt(source, 'ephemeralSweepIntervalMs', {
    min: 0,
    max: 24 * 60 * 60 * 1000,
    fallback: DEFAULT_CONFIG.ephemeralSweepIntervalMs,
    warnings,
  })
  const maxEphemeralSessions = readInt(source, 'maxEphemeralSessions', {
    min: 0,
    max: 10_000,
    fallback: DEFAULT_CONFIG.maxEphemeralSessions,
    warnings,
  })

  return {
    config: {
      ...DEFAULT_CONFIG,
      port,
      host,
      token,
      interactionMode,
      maxWaitMs,
      defaultWaitMs: Math.min(defaultWaitMs, maxWaitMs),
      discoveryPath,
      statePath,
      ephemeralIdleArchiveMs,
      ephemeralSweepIntervalMs,
      maxEphemeralSessions,
      defaultEphemeral: readBoolean(source, 'defaultEphemeral', { fallback: DEFAULT_CONFIG.defaultEphemeral, warnings }),
      customInstructions: readCustomInstructions(source, 'customInstructions', { warnings }),
      exposeSubagents: readBoolean(source, 'exposeSubagents', { fallback: DEFAULT_CONFIG.exposeSubagents, warnings }),
      exposeZcodeTools: readExposeZcodeTools(source.exposeZcodeTools, warnings),
    },
    warnings,
  }
}

/** `exposeZcodeTools` accepts the literal `'auto'`, or a boolean. */
function readExposeZcodeTools(value, warnings) {
  if (value === undefined) return DEFAULT_CONFIG.exposeZcodeTools
  if (value === 'auto' || value === true || value === false) return value
  warnings.push(`config.exposeZcodeTools: expected "auto", true or false; using ${JSON.stringify(DEFAULT_CONFIG.exposeZcodeTools)}`)
  return DEFAULT_CONFIG.exposeZcodeTools
}

/**
 * Clamp one caller-supplied timeout.
 *
 * @param {unknown} requested - the MCP argument (may be absent or invalid).
 * @param {number} fallback - the default applied when absent.
 * @param {number} max - the configured ceiling.
 * @returns {number} a positive integer millisecond budget.
 */
export function clampTimeout(requested, fallback, max) {
  if (requested === undefined || requested === null) return Math.min(fallback, max)
  const value = typeof requested === 'string' && requested.trim() !== '' ? Number(requested) : requested
  if (typeof value !== 'number' || !Number.isFinite(value)) return Math.min(fallback, max)
  return Math.max(MIN_WAIT_MS, Math.min(Math.trunc(value), max))
}