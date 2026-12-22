import { openProject } from '../../src/store/index.js';

const folder = process.argv[2];
if (typeof folder !== 'string' || folder.length === 0) {
  process.stderr.write('missing project folder\n');
  process.exit(2);
}

let store;
try {
  store = openProject(folder).store;
} catch {
  process.stderr.write('could not open project\n');
  process.exit(1);
}

let doc = store.readDoc().doc;

function commitOnce() {
  const next = {
    ...doc,
    revision: doc.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  store.commitDoc(next, {
    revisionBefore: doc.revision,
    revisionAfter: next.revision,
    label: `kill test ${next.revision}`,
    source: 'system',
    patches: [],
    inversePatches: [],
  });
  doc = next;
}

try {
  commitOnce();
  process.stdout.write('ready\n');
} catch {
  process.stderr.write('initial commit failed\n');
  process.exit(1);
}

function loop() {
  try {
    commitOnce();
  } catch {
    process.stderr.write('commit failed\n');
    process.exit(1);
  }
  setImmediate(loop);
}

loop();
