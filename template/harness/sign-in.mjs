// Signs a DSH host in to an OAuth MCP server declared as a plain server row: when the server waits
// for authorization, start it and print the sign-in link in the terminal running DSH. Links expire
// (authorizationTimeoutMs); a new one is printed when that happens. Plain rows get no Connect button
// on the Plugins page, hence this helper.
export const name = 'dsh-chain-mcp-sign-in'

export function apply(ctx, config) {
  const server = config?.server ?? 'octap'
  ctx.inject(['mcpManager'], (scope) => {
    let last = ''
    const tick = async () => {
      const view = (await scope.mcpManager.list()).find((entry) => entry.name === server)
      if (!view) return
      const phase = view.authorization?.phase
      if (view.status?.state === 'waiting-authorization' && (!phase || phase === 'failed' || phase === 'cancelled')) {
        await scope.mcpManager.startAuthorization(server)
      }
      const url = view.authorization?.phase === 'waiting-browser' ? view.authorization.authorizationUrl : undefined
      const line = url ? `[sign-in] ${server}: open this link to sign in →\n${url}` : `[sign-in] ${server}: ${view.status?.state}${view.status?.reason ? ` (${view.status.reason})` : ''}`
      if (line !== last) {
        last = line
        console.log(line)
      }
    }
    const timer = setInterval(() => tick().catch((error) => console.log(`[sign-in] ${server}: ${error.message}`)), 2000)
    scope.effect(() => () => clearInterval(timer), `sign-in helper for ${server}`)
  })
}
