import { useState } from 'react';

type PingState = { status: 'idle' } | { status: 'ok'; value: string } | { status: 'error' };

export function App() {
  const [pingState, setPingState] = useState<PingState>({ status: 'idle' });

  async function handlePing(): Promise<void> {
    try {
      const value = await window.api.ping();
      setPingState({ status: 'ok', value });
    } catch {
      setPingState({ status: 'error' });
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-950 text-slate-100">
      <section className="w-full max-w-md space-y-6 rounded-xl border border-slate-800 bg-slate-900 p-8">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">AVE</h1>
          <p className="mt-2 text-sm text-slate-400">AI video editor desktop shell</p>
        </div>
        <button
          type="button"
          className="rounded-md bg-cyan-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-cyan-400"
          onClick={() => {
            void handlePing();
          }}
        >
          Ping main process
        </button>
        <p className="text-sm text-slate-300" data-testid="ping-result">
          {pingState.status === 'idle' ? 'Not pinged yet.' : null}
          {pingState.status === 'ok' ? `Response: ${pingState.value}` : null}
          {pingState.status === 'error' ? 'Ping failed.' : null}
        </p>
      </section>
    </main>
  );
}
