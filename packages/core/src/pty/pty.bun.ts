import { Terminal } from "bun-pty"
import type { Exit, Opts, Proc } from "./pty"

export type { Disp, Exit, Opts, Proc } from "./pty"

// Lazunox: bun-pty 0.4.8 hace su primera lectura dentro del constructor, antes de que nadie pueda suscribirse. Si el
// proceso ya terminó en ese momento, el aviso de salida (y la primera salida) se pierde y el terminal queda "running"
// para siempre. Aquí el constructor no lee: `spawn` empieza a leer cuando alguien escucha. La biblioteca nativa
// conserva hasta entonces la salida y el código. Al subir bun-pty, comprobar que `_startReadLoop` sigue existiendo.
const startReadLoop: () => Promise<void> = Reflect.get(Terminal.prototype, "_startReadLoop")
class ListenedTerminal extends Terminal {}
Reflect.set(ListenedTerminal.prototype, "_startReadLoop", () => Promise.resolve())

export function spawn(file: string, args: string[], opts: Opts): Proc {
  const pty = new ListenedTerminal(file, args, opts)
  const listeners = new Set<(event: Exit) => void>()
  let reading = false
  let exit: Exit | undefined

  // En un microtask, para que los oyentes registrados en el mismo tramo síncrono reciban también la primera lectura.
  const read = () => {
    if (reading) return
    reading = true
    queueMicrotask(() => startReadLoop.call(pty))
  }

  pty.onExit((event) => {
    if (exit) return
    exit = event
    // bun-pty solo cierra el PTY nativo en kill(): sin esto, cada proceso que termina solo deja tres descriptores
    // abiertos hasta cerrar el motor. El aviso repetido que emite kill() lo descarta la guarda de arriba.
    pty.kill()
    for (const listener of [...listeners]) listener(event)
  })

  return {
    pid: pty.pid,
    onData(listener) {
      const disposable = pty.onData(listener)
      read()
      return disposable
    },
    onExit(listener) {
      listeners.add(listener)
      read()
      const ended = exit
      if (ended) queueMicrotask(() => listeners.has(listener) && listener(ended))
      return { dispose: () => void listeners.delete(listener) }
    },
    write(data) {
      pty.write(data)
    },
    resize(cols, rows) {
      pty.resize(cols, rows)
    },
    kill(signal) {
      pty.kill(signal)
    },
  }
}
