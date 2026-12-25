import { expect } from "bun:test"
import { Effect } from "effect"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { PedidoPendiente } from "@/session/pedido-pendiente"
import { Session } from "@/session/session"
import { PartID } from "@/session/schema"
import { createModel, itCompaction, llm, plano, ref, userMsg, wide, withCompaction } from "./compactacion-util"

for (const n of [1, 80]) {
  itCompaction.instance(`al rechazar 48000 caracteres en ${n} partes disminuye lo enviado al reintentar`, () => {
    const model = llm()
    return Effect.gen(function* () {
      const session = yield* Session.Service
      const { id } = yield* session.create({})
      const texto = "palabra ".repeat(6000 / n)
      const user = yield* userMsg(id, texto)
      yield* session.updateMessage({...user, tools: {read:false}})
      for (let i = 1; i < n; i++) yield* session.updatePart({
        id: PartID.ascending(),sessionID:id,messageID:user.id,type:"text",text:texto,
      })
      const config = createModel({context:20_000,output:4_000})
      const original = yield* MessageV2.filterCompactedEffect(id)
      const antes = plano(yield* MessageV2.toModelMessagesEffect(original,config))
      yield* SessionCompaction.use.create({sessionID:id, agent:"build", model:ref,auto:true,overflow:true})
      const messages = yield* MessageV2.filterCompactedEffect(id)
      const accion = yield* SessionCompaction.use.process({sessionID:id, messages,parentID:messages.at(-1)!.info.id,auto:true, overflow:true})
      const despues = yield* MessageV2.filterCompactedEffect(id)
      const enviado = plano(yield* MessageV2.toModelMessagesEffect(despues,config))
      console.log(JSON.stringify({n,accion,antes:antes.length,despues:enviado.length, estimadoInicial:PedidoPendiente.peso(original),
        estimadoFinal:PedidoPendiente.peso(despues), avisos:enviado.split("Aviso del motor").length-1, resumenes:model.peticiones.length}))
      expect(accion).toBe("continue")
      expect(enviado.length).toBeLessThan(antes.length)
    }).pipe(withCompaction({llm:model.llmLayer,provider:wide(20_000,4_000)}))
  })
}
