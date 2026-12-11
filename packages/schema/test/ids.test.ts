import { describe, expect, it } from 'vitest';
import { ID_PREFIXES, isId, newId, type IdPrefix } from '../src/ids';
import { Id } from '../src/schema';

const VALID_ULID = '01JH8Z3V6K9Q2M4N5P7R8S0T1W';
const ALL_PREFIXES: IdPrefix[] = [
  'prj',
  'ast',
  'seq',
  'trk',
  'clip',
  'lnk',
  'cap',
  'sty',
  'job',
  'evt',
  'patch',
  'trn',
];

describe('ID_PREFIXES', () => {
  it('contains exactly the 12 approved prefixes', () => {
    expect(ID_PREFIXES).toEqual(ALL_PREFIXES);
  });
});

describe('newId', () => {
  it.each(ALL_PREFIXES)('creates a valid %s ID', (prefix) => {
    const id = newId(prefix);

    expect(id.startsWith(`${prefix}_`)).toBe(true);
    expect(id).toHaveLength(prefix.length + 1 + 26);
    expect(Id.safeParse(id).success).toBe(true);
    expect(isId(prefix, id)).toBe(true);
  });

  it('creates valid clip and transcript IDs', () => {
    expect(isId('clip', newId('clip'))).toBe(true);
    expect(isId('trn', newId('trn'))).toBe(true);
  });
});

describe('isId', () => {
  it('requires both the expected prefix and a valid ULID', () => {
    const clipId = `clip_${VALID_ULID}`;

    expect(isId('clip', clipId)).toBe(true);
    expect(isId('trn', clipId)).toBe(false);
  });

  it('rejects an unknown prefix on the value', () => {
    expect(isId('clip', `bad_${VALID_ULID}`)).toBe(false);
  });

  it('rejects uppercase prefixes', () => {
    expect(isId('clip', `CLIP_${VALID_ULID}`)).toBe(false);
    expect(Id.safeParse(`CLIP_${VALID_ULID}`).success).toBe(false);
  });

  it('rejects U in the ULID portion', () => {
    const invalid = 'clip_01JH8Z3V6K9Q2M4N5P7R8S0T1U';

    expect(isId('clip', invalid)).toBe(false);
    expect(Id.safeParse(invalid).success).toBe(false);
  });

  it('rejects wrong ULID lengths', () => {
    expect(isId('clip', `clip_${VALID_ULID.slice(0, 25)}`)).toBe(false);
    expect(isId('clip', `clip_${VALID_ULID}X`)).toBe(false);
  });

  it('rejects non-string values', () => {
    expect(isId('clip', null)).toBe(false);
    expect(isId('clip', undefined)).toBe(false);
    expect(isId('clip', 42)).toBe(false);
    expect(isId('clip', {})).toBe(false);
  });
});
