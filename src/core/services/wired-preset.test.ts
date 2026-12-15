/**
 * The wired preset name is read from a committed `.mcp.json`, so it is repository text. A name
 * that is an Object.prototype member (`constructor`, `toString`) must resolve to "no such preset",
 * not to a function that the callers then treat as a Set: that threw in orient, in the prompt
 * hook and in the digest, which silenced the evidence for the whole repository.
 */
import { describe, expect, it } from 'vitest';
import { enablingCommandFor, presetToolNames } from './wired-preset.js';

describe('a prototype key as the wired preset', () => {
  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])('%s is an unknown preset: an empty set', async (name) => {
    const tools = await presetToolNames(name);
    expect(tools).toBeInstanceOf(Set);
    expect(tools?.size).toBe(0);
  });

  it('a registered preset still resolves, and guidance still names a command', async () => {
    expect((await presetToolNames('substrate'))?.has('orient')).toBe(true);
    await expect(enablingCommandFor('record_decision', 'constructor')).resolves.toEqual(expect.any(String));
  });
});
