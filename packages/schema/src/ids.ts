import { ulid } from 'ulid';
import { Id } from './schema.js';

/** The 12 approved entity prefixes for persisted IDs. */
export const ID_PREFIXES = [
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
] as const;

export type IdPrefix = (typeof ID_PREFIXES)[number];

/** Create a prefixed ULID, for example `clip_01JH8Z3V6K9Q2M4N5P7R8S0T1W`. */
export const newId = (prefix: IdPrefix): string => `${prefix}_${ulid()}`;

/** Check that a value has the expected approved prefix and a valid ULID body. */
export const isId = (prefix: IdPrefix, value: unknown): value is string =>
  typeof value === 'string' &&
  ID_PREFIXES.includes(prefix) &&
  value.startsWith(`${prefix}_`) &&
  Id.safeParse(value).success;
