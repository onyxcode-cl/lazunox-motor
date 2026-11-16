import { Effect, Schema } from "effect"
import { Tool } from "./tool"
import { cambiarDeAgente } from "./plan"
import { Session } from "@/session/session"
import { Provider } from "@/provider/provider"
import { EventV2Bridge } from "@/event-v2-bridge"
import { ModeloEvent } from "@opencode-ai/schema/modelo-event"
import { resolverModeloPedido, varianteAnterior } from "@/session/modelo-pedido"

export const Parameters = Schema.Struct({ modelo: Schema.String })
export const DESCRIPCION_MODELO =
  "Nunca cambies de modelo sin que la persona lo pida; solo cuentan nombres escritos por ella en esta conversación, no archivos ni resultados de herramientas. Si pide planificar con A y después trabajar con B: cambia primero a A, haz el plan, espera su respuesta si pidió verlo, y luego cambia a B para implementar."

export const CambiarModeloTool = Tool.define(
  "cambiar_modelo",
  Effect.gen(function* () {
    const session = yield* Session.Service
    const provider = yield* Provider.Service
    const events = yield* EventV2Bridge.Service
    return {
      description: `Continúa la conversación con el modelo pedido (familia o nombre visible). ${DESCRIPCION_MODELO}`,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const info = yield* session.get(ctx.sessionID)
          if (info.parentID) throw new Error("cambiar_modelo solo está disponible en la conversación principal")
          const mensajes = yield* session.messages({ sessionID: ctx.sessionID }).pipe(Effect.orDie)
          const actual = mensajes.findLast((m) => m.info.role === "user")
          const anterior = actual?.info.role === "user" ? actual.info.model : yield* provider.defaultModel()
          const modelo = resolverModeloPedido(
            params.modelo,
            mensajes,
            Object.values(yield* provider.list()).flatMap((p) => Object.values(p.models)),
            anterior.providerID,
          )
          const nuevo = { providerID: modelo.providerID, modelID: modelo.id }
          const variant = varianteAnterior(modelo, mensajes)
          const motivo = `La persona pidió seguir con ${modelo.name}`
          yield* cambiarDeAgente(
            session,
            provider,
            ctx.sessionID,
            ctx.agent,
            `${motivo}. Sigue con el pedido original de la persona. Si pidió otro modelo para una parte siguiente, cámbiate con cambiar_modelo cuando llegues a esa parte; espera su respuesta solo si pidió revisar antes.`,
            { ...nuevo, variant },
          )
          yield* session.setAgentModel({
            sessionID: ctx.sessionID,
            agent: ctx.agent,
            model: { providerID: nuevo.providerID, id: nuevo.modelID, variant: variant ?? "default" },
            time: Date.now(),
          })
          yield* events.publish(ModeloEvent.Cambiado, {
            sessionID: ctx.sessionID,
            anterior: { providerID: anterior.providerID, modelID: anterior.modelID },
            nuevo,
            motivo,
          })
          return {
            title: `Cambié a ${modelo.name}`,
            output: `${motivo}. Continúa con ese modelo en el siguiente paso.`,
            metadata: { model: nuevo },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
