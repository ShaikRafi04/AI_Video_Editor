import { Rational as RationalSchema } from './schema.js';
import type { Rational as TimeRational } from './time.js';

export const PACKAGE_NAME = '@ave/schema';

export type { Frame, Micros } from './time.js';
export type Rational = TimeRational;
export const Rational = RationalSchema;
export { framesToUs, usToFrames, snapUs, framesToSamples, sourceOutUs } from './time.js';
export * from './schema.js';
export * from './ids.js';
export * from './errors.js';
export * from './timeline-ops.js';
