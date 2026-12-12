import { describe, expect, it } from 'vitest';
import { buildDropExpression, selectDroppedFrames } from '../src/vfr.ts';

describe('deterministic VFR frame dropping', () => {
  it('selects the same frames for the same seed and probability', () => {
    const first = selectDroppedFrames(900, 0x5eed1234, 0.1);
    const second = selectDroppedFrames(900, 0x5eed1234, 0.1);

    expect(first).toEqual(second);
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(900);
  });

  it('never drops frame zero and keeps sorted unique indices', () => {
    const dropped = selectDroppedFrames(900, 12345, 0.1);

    expect(dropped).not.toContain(0);
    expect([...dropped].sort((left, right) => left - right)).toEqual(dropped);
    expect(new Set(dropped).size).toBe(dropped.length);
  });

  it('produces a select expression covering every dropped frame', () => {
    const expression = buildDropExpression([3, 7, 42]);

    expect(expression).toBe('not(eq(n,3)+eq(n,7)+eq(n,42))');
  });
});
