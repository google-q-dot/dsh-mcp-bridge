/**
 * `@local/dsh-mcp-bridge` — a Cordis Host plugin that serves the MCP protocol
 * from inside the running DeepSeek Harness desktop process.
 *
 * Applying this row means: open a loopback MCP endpoint, publish where it is
 * (`~/.dsh/mcp-bridge.json`, mode 0600, token reused across restarts), intercept
 * the two human-in-the-loop waterfalls ahead of the desktop forwarder, and keep
 * everything alive only for as long as this fiber lives.
 *
 * The whole lifecycle is one `ctx.effect`, so a reload or an unload closes the
 * listener, settles every suspended approval/question, and only then retires the
 * discovery record — and only if that record is still ours.
 *
 * @module @local/dsh-mcp-bridge
 */

import { normalizeConfig } from './src/config.js'
import { defaultDiscoveryPath, defaultStatePath, newInstanceId, publishDiscovery, resolveToken, retireDiscovery } from './src/discovery.js'
import { createOps } from './src/dsh-ops.js'
import { createHttpBridge } from './src/http-server.js'
import { createInteractionGate } from './src/interaction-gate.js'
import { createMcpProtocol } from './src/mcp-server.js'
import { createSessionLifecycle } from './src/session-lifecycle.js'
import { createStateStore } from './src/state-store.js'
import { createToolRegistry } from './src/mcp-tools.js'

/** Loader row / plugin identity. */
export const name = 'dsh-mcp-bridge'

/**
 * Only the service without which the bridge cannot work at all is a hard
 * dependency. Everything else (commands, workspaces, jobs, subagents,
 * userQuestions, typertGateway, permissionPresets, workingDirectory) is read
 * through `ctx.get()` at call time, so a leaner profile still activates the
 * bridge and reports a precise `SERVICE_UNAVAILABLE` instead of silently never
 * starting.
 */
export const inject = ['sessionController']

/**
 * Plugin body.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {unknown} rawConfig - the Loader row's `config`.
 */
export function apply(ctx, rawConfig) {
  const { config, warnings } = normalizeConfig(rawConfig)
  const logger = ctx.logger
  for (const warning of warnings) logger.warn('mcp-bridge: %s', warning)

  ctx.effect(() => {
    const instanceId = newInstanceId()
    const discoveryPath = config.discoveryPath ?? defaultDiscoveryPath()
    const statePath = config.statePath ?? defaultStatePath()
    const token = resolveToken({ explicitToken: config.token, path: discoveryPath })
    const life = new AbortController()
    /** Mutable copy: a failed bind may fall back to an ephemeral port. */
    const runtimeConfig = { ...config }

    const stateStore = createStateStore({ path: statePath, logger })
    const gate = createInteractionGate({ ctx, config, logger, statePath, stateStore })
    const lifecycle = createSessionLifecycle({ ctx, config, gate, stateStore, logger })
    const stopLifecycle = lifecycle.start()
    const ops = createOps({ ctx, config, gate, logger, life, lifecycle })
    // Optional service: no inject, no import. A profile without
    // @local/dsh-workflow-zcode keeps exactly the base 27 tools.
    const getZcodeService = () => {
      try {
        return ctx.get?.('zcodeWorkflow')
      } catch {
        return undefined
      }
    }
    const registry = createToolRegistry({ ops, gate, config, logger, getZcodeService })
    const protocol = createMcpProtocol({ registry, logger, toolListChanged: true, customInstructions: config.customInstructions })
    const bridge = createHttpBridge({ config: runtimeConfig, registry, protocol, token, instanceId, logger })

    // The workflow plugin may load after this one (or be hot-reloaded). The
    // registry recomputes `tools/list` on every call; this listener additionally
    // tells connected clients that the list changed, when they hold a GET stream.
    const offService = ctx.on?.('internal/service', (serviceName) => {
      if (serviceName !== 'zcodeWorkflow') return
      const available = Boolean(getZcodeService())
      logger.info('mcp-bridge: zcodeWorkflow service %s; announcing tools/list_changed', available ? 'available' : 'gone')
      bridge.notifyToolsChanged()
    })

    let endpoint
    const starting = (async () => {
      try {
        endpoint = await bridge.start()
      } catch (error) {
        const code = error?.code
        logger.warn('mcp-bridge: cannot bind %s:%d (%s); falling back to an ephemeral port', runtimeConfig.host, runtimeConfig.port, code ?? error?.message ?? String(error))
        runtimeConfig.port = 0
        endpoint = await bridge.start()
      }
      publishDiscovery({
        path: discoveryPath,
        host: endpoint.host,
        port: endpoint.port,
        token,
        instanceId,
        dshVersion: process.env.DSH_VERSION,
      })
      logger.info('mcp-bridge: listening on %s (discovery: %s)', endpoint.url, discoveryPath)
      return endpoint
    })().catch((error) => {
      logger.error('mcp-bridge: failed to start: %s', error?.stack ?? error?.message ?? String(error))
      throw error
    })

    return async () => {
      offService?.()
      await stopLifecycle()
      life.abort(Object.assign(new Error('the MCP bridge is shutting down'), { name: 'AbortError' }))
      gate.dispose()
      try {
        await starting
      } catch {
        /* start already logged its failure */
      }
      await bridge.close()
      const retired = retireDiscovery(discoveryPath, instanceId)
      logger.info('mcp-bridge: stopped (%s)', retired)
    }
  }, 'mcp-bridge: loopback endpoint and interaction gate')
}

