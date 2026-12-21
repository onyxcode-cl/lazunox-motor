export * as ModeloEvent from "./modelo-event"

import { Schema } from "effect"
import { Event } from "./event"
import { SessionID } from "./session-id"
import { Provider } from "./provider"
import { Model } from "./model"

const Referencia = Schema.Struct({ providerID: Provider.ID, modelID: Model.ID })

// Evento de compatibilidad de Lazunox: el cambio se ejecuta en el motor V1.
export const Cambiado = Event.define({
  type: "session.modelo.cambiado",
  schema: {
    sessionID: SessionID,
    anterior: Referencia,
    nuevo: Schema.Struct({ ...Referencia.fields, variant: Schema.optionalKey(Schema.String) }),
    motivo: Schema.String,
  },
})

export const Definitions = Event.inventory(Cambiado)
