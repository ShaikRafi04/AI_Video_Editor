import type { Project } from '@ave/schema';

type CaptionStyle = Project['captionStyles'][number];

/** Orientation-specific caption build/style variants. */
export type CaptionOrientation = 'landscape' | 'vertical';

/** Caption presets from PRD Appendix D.2. */
export type CaptionPresetName = 'clean' | 'bold_shorts' | 'karaoke';

export interface CaptionOrientationPresets {
  readonly landscape: CaptionStyle;
  readonly vertical: CaptionStyle;
}

/** Deterministic fixed style IDs for all Appendix D.2 presets. */
export interface CaptionPresetSet {
  readonly clean: CaptionOrientationPresets;
  readonly bold_shorts: CaptionOrientationPresets;
  readonly karaoke: CaptionOrientationPresets;
}

const presetId = (index: number): string => `sty_${String(index).padStart(26, '0')}`;

function cleanPreset(orientation: CaptionOrientation, index: number): CaptionStyle {
  return {
    id: presetId(index),
    name: 'Clean',
    fontFamily: 'Inter',
    fontSizePct: orientation === 'landscape' ? 4.2 : 4,
    primaryColor: '#FFFFFF',
    secondaryColor: '#FFFFFF',
    outlineColor: '#000000',
    outlinePx: 3,
    position: 'bottom',
    marginVPct: 8,
    uppercase: false,
    maxLines: 2,
    maxCharsPerLine: orientation === 'landscape' ? 42 : 24,
    highlight: 'none',
  };
}

function boldShortsPreset(index: number, highlight: 'none' | 'word'): CaptionStyle {
  return {
    id: presetId(index),
    name: highlight === 'word' ? 'Karaoke' : 'Bold Shorts',
    fontFamily: 'Anton',
    fontSizePct: 5.5,
    primaryColor: highlight === 'word' ? '#FFD400' : '#FFFFFF',
    secondaryColor: '#FFFFFF',
    outlineColor: '#000000',
    outlinePx: 6,
    position: 'bottom',
    marginVPct: 22,
    uppercase: true,
    maxLines: 2,
    maxCharsPerLine: 22,
    highlight,
  };
}

const cleanLandscape = Object.freeze(cleanPreset('landscape', 1));
const cleanVertical = Object.freeze(cleanPreset('vertical', 2));
const boldLandscape = Object.freeze(boldShortsPreset(3, 'none'));
const boldVertical = Object.freeze(boldShortsPreset(4, 'none'));
const karaokeLandscape = Object.freeze(boldShortsPreset(5, 'word'));
const karaokeVertical = Object.freeze(boldShortsPreset(6, 'word'));

/**
 * Appendix D.2 caption styles as schema-valid `CaptionStyle` objects.
 *
 * Presets are deterministic and frozen; IDs are fixed valid `sty_` ULIDs so
 * built-in styles never change between runs. `getCaptionPreset` returns a
 * copy that callers may safely place into a project document.
 */
export const CAPTION_PRESETS: CaptionPresetSet = Object.freeze({
  clean: Object.freeze({ landscape: cleanLandscape, vertical: cleanVertical }),
  bold_shorts: Object.freeze({ landscape: boldLandscape, vertical: boldVertical }),
  karaoke: Object.freeze({ landscape: karaokeLandscape, vertical: karaokeVertical }),
});

/**
 * Return a copy of the requested Appendix D.2 caption preset.
 *
 * `clean` uses 4.2% font height with 42 characters per line in landscape and
 * 4.0% with 24 characters per line in vertical orientation. `bold_shorts`
 * uses 5.5% Anton, heavy 6 px outline, 22% bottom margin, uppercase, two lines
 * of up to 22 characters. `karaoke` is `bold_shorts` with word highlighting
 * (`PrimaryColour` `#FFD400`, `SecondaryColour` `#FFFFFF`).
 */
export function getCaptionPreset(
  name: CaptionPresetName,
  orientation: CaptionOrientation,
): CaptionStyle {
  return { ...CAPTION_PRESETS[name][orientation] };
}
