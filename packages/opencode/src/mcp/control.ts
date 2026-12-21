import { isRecord } from "@/util/record"

type MarcaCampo = { version: 1; campo: true } | { version: 2; campo: true; id: string }

/** El escritorio solo marca la escritura releída en el mismo campo. Un clic o el texto de salida no bastan. */
export function marcaCampoConfirmado(key: string, args: unknown, marca: unknown): MarcaCampo | undefined {
  if (!isRecord(marca) || marca.campo !== true || !esEscritura(key, args)) return
  const cantidadClaves = Object.keys(marca).length
  if (marca.version === 1 && cantidadClaves === 2) return { version: 1, campo: true }
  if (
    marca.version === 2 &&
    cantidadClaves === 3 &&
    typeof marca.id === "string" &&
    marca.id.length === 32 &&
    /^[0-9a-f]+$/.test(marca.id)
  ) {
    return { version: 2, campo: true, id: marca.id }
  }
}

export function campoConfirmado(key: string, args: unknown, marca: unknown) {
  return marcaCampoConfirmado(key, args, marca) !== undefined
}

function esEscritura(key: string, args: unknown) {
  if (!isRecord(args)) return false
  if (key === "computer_type_text") return typeof args.text === "string" && args.text.length > 0
  if (key === "computer_app_set_value" || key === "computer_app_insert_text") {
    if (typeof args.app !== "string" || !args.app.trim() || typeof args.ref !== "string" || !args.ref.trim()) return false
    // Vaciar un campo con set_value puede ser una edición. Una inserción vacía no lo es.
    if (key === "computer_app_set_value") return typeof args.value === "string"
    return typeof args.text === "string" && args.text.length > 0
  }
  if (key !== "computer_batch" || args.status === true || !Array.isArray(args.actions)) return false
  return args.actions.some(
    (step: unknown) =>
      isRecord(step) &&
      step.tool === "type_text" &&
      isRecord(step.args) &&
      typeof step.args.text === "string" &&
      step.args.text.length > 0,
  )
}
