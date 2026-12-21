/** Nombres exactos registrados por el servidor de video de la app. */
export function generaCuadros(tool: unknown) {
  return tool === "video_cuadros" || tool === "video_render"
}

export const REVISION_SIN_VISION =
  "[El modelo no recibe los cuadros, aunque el informe mencione adjuntos. Usa los avisos, la cobertura y las mediciones de movimiento. " +
  "Si la exportación solicitada sigue pendiente y los controles técnicos lo permiten, continúa. Indica que faltó la revisión visual.]"
