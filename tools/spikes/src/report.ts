import { writeFile } from 'node:fs/promises';

export interface Check {
  name: string;
  pass: boolean;
  expected: string;
  actual: string;
  detail: string;
}

function display(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '-';
  return String(value);
}

export function makeCheck(
  name: string,
  pass: boolean,
  expected: string | number | boolean | null,
  actual: string | number | boolean | null,
  detail = '',
): Check {
  return {
    name,
    pass,
    expected: display(expected),
    actual: display(actual),
    detail,
  };
}

export function printChecks(checks: readonly Check[]): void {
  for (const check of checks) {
    const status = check.pass ? 'PASS' : 'FAIL';
    const suffix = check.detail ? ` (${check.detail})` : '';
    console.log(
      `${status}  ${check.name}: expected ${check.expected}, actual ${check.actual}${suffix}`,
    );
  }
}

export async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
