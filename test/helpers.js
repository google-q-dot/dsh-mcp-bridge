/**
 * Test doubles for the Host side.
 *
 * The real Cordis context is replaced by the three things the bridge actually
 * uses: `get()` for services, `on()` for waterfall listeners (honouring
 * `prepend`), and `effect()` for scoped cleanup. `runWaterfall` reproduces
 * Cordis's dispatch order — outermost listener first, `next()` continuing the
 * chain — so a test can prove who claimed a request, not merely that a handler
 * was called.
 */

export function quietLogger() {
  const messages = { info: [], warn: [], error: [], debug: [] }
  const record = (level) => (format, ...args) => {
    messages[level].push([format, ...args].join(' '))
  }
  return { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug'), messages }
}

export function createMockContext({ services = {}, logger = quietLogger() } = {}) {
  const hooks = new Map()
  const emitted = []
  const ctx = {
    logger,
    get(name) {
      return services[name]
    },
    emit(event, ...args) {
      emitted.push([event, ...args])
    },
    on(event, listener, options) {
      const opts = typeof options === 'boolean' ? { prepend: options } : (options ?? {})
      const list = hooks.get(event) ?? []
      const hook = { listener, prepend: opts.prepend === true }
      if (hook.prepend) list.unshift(hook)
      else list.push(hook)
      hooks.set(event, list)
      return () => {
        const index = list.indexOf(hook)
        if (index >= 0) list.splice(index, 1)
        return index >= 0
      }
    },
    effect(fn) {
      return fn()
    },
    hooks,
    emitted,
    services,
  }

  /**
   * Dispatch one waterfall the way Cordis does.
   *
   * @param {string} event - event name.
   * @param {object} request - listener argument.
   * @param {Function} [inner] - the innermost (built-in) behaviour.
   * @returns {Promise<any>} the outermost listener's answer.
   */
  ctx.runWaterfall = async (event, request, inner = async () => 'unavailable') => {
    const list = [...(hooks.get(event) ?? [])]
    const call = async (index) => {
      if (index >= list.length) return await inner()
      const hook = list[index]
      let called = false
      const next = () => {
        if (called) throw new Error('next() called twice')
        called = true
        return call(index + 1)
      }
      return await hook.listener(request, next)
    }
    return await call(0)
  }

  return ctx
}

/** Minimal agent double: the gate only reads ids and the session header. */
export function mockAgent(sessionId, header = {}) {
  return { id: sessionId, session: { id: sessionId, header } }
}

/** A promise plus a note of whether it settled, for "still suspended" claims. */
export function observe(promise) {
  const state = { settled: false, value: undefined, error: undefined }
  const tracked = promise.then(
    (value) => {
      state.settled = true
      state.value = value
      return value
    },
    (error) => {
      state.settled = true
      state.error = error
      throw error
    },
  )
  tracked.catch(() => {})
  return { state, promise: tracked }
}

/** Let pending microtasks and one macrotask run. */
export function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}