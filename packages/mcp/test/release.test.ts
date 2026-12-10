import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'))

/**
 * server.json is what the official MCP Registry lists. The Registry checks it against the published npm package,
 * so a mismatch only shows up when publishing. These checks catch it earlier.
 */
describe('registry entry', () => {
  const pkg = read('package.json')
  const server = read('server.json')

  it('names the same server and version as package.json', () => {
    expect(server.name).toBe(pkg.mcpName)
    expect(server.version).toBe(pkg.version)
    expect(server.packages).toHaveLength(1)
    expect(server.packages[0]).toMatchObject({ registryType: 'npm', identifier: pkg.name, version: pkg.version })
  })

  it('uses the namespace of the GitHub account that owns the repository, with its exact spelling', () => {
    // The Registry grants `io.github.<login>/*` with the login as GitHub spells it.
    const owner = String(pkg.repository.url).match(/github\.com\/([^/]+)\//)?.[1]
    expect(server.name.startsWith(`io.github.${owner}/`)).toBe(true)
    expect(server.repository.url).toBe(`https://github.com/${owner}/AicialNote`)
  })

  it('keeps within the Registry limits', () => {
    expect(server.description.length).toBeLessThanOrEqual(100)
    expect(server.title.length).toBeLessThanOrEqual(100)
  })

  it('never offers full access to passwords as a setting a client could fill in', () => {
    // Full access is chosen on the page that explains it (docs/mcp.md), not in an install form.
    const names = server.packages[0].environmentVariables.map((v: { name: string }) => v.name)
    expect(names).not.toContain('AICIALNOTE_ACCESS')
  })
})
