import { expect } from "bun:test"
import { Effect } from "effect"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { Session } from "@/session/session"
import { assistantMsg, createModel, itCompaction, llm, plano, ref, reply, userMsg, wide, withCompaction } from "./compactacion-util"
const casos = [
 {caso:'cantidad-breve',dichos:['Haz el catálogo con una foto por producto.','Cambia a dos fotos por producto.','Mejor tres.'],serie:'Ahora procesa el lote '},
 {caso:'cantidad-explícita',dichos:['Haz el catálogo con una foto por producto.','Cambia a dos fotos por producto.','Mejor tres fotos por producto.'],serie:'Ahora procesa el lote '},
 {caso:'títulos-cadena',dichos:['Prepara una guía. Usa siempre azul en los títulos.', 'Desde ahora el color de los títulos es verde.', 'Ahora los títulos en rojo.'],serie:'Cambia los títulos del bloque '},
 {caso:'títulos-control',dichos:['Prepara una guía. Usa siempre azul en los títulos.', 'Desde ahora el color de los títulos es verde.', 'Ahora los títulos en rojo.'],serie:'Ahora procesa el lote '},
 {caso:'retirada',dichos:['Prepara una guía. No añadas títulos.', 'Ya puedes incluir títulos.'],serie:'Cambia los títulos del bloque '},
 {caso:'retirada-segunda',dichos:['Prepara una guía. No añadas títulos.', 'Ya puedes incluir títulos.','Quita los títulos otra vez.'],serie:'Cambia el tamaño de los títulos del bloque '},
]
for (const {caso,dichos,serie} of casos) itCompaction.instance(caso,()=>{
 const simulacion=llm()
 return Effect.gen(function* () {
  const {id}=yield* (yield* Session.Service).create({})
  const resultados=[]
  for(let i=1;i<=28;i++){
    const frase=dichos[i-1]??(serie+i+'.')
    const pedido=yield* userMsg(id,frase)
    yield* assistantMsg(id,pedido.id,{text:'Hecho.',tokens:9000})
    if(i%4) continue
    simulacion.push(reply('## Objective\nContinuar la tarea.'))
    yield* SessionCompaction.use.create({sessionID:id,agent:'build',model:ref,auto:true})
    const messages=yield* MessageV2.filterCompactedEffect(id)
    expect(yield* SessionCompaction.use.process({sessionID:id,messages,parentID:messages.at(-1)!.info.id,auto:true})).toBe('continue')
    const enviado=plano(yield* MessageV2.toModelMessagesEffect(yield* MessageV2.filterCompactedEffect(id),createModel({context:40000,output:4000})))
    const pos=dichos.map(x=>enviado.lastIndexOf(x))
    const sigue=pos.at(-1)!>=0&&pos.slice(0,-1).every(p=>p<pos.at(-1)!)
    const avisa=enviado.includes('pedidos_omitidos')
    const salida=i===24?enviado:''
    console.log('DATOS '+JSON.stringify({caso,i,pos,sigue,avisa,salida}))
    resultados.push(sigue)
  }
  expect(simulacion.peticiones.length).toBe(7)
  expect(resultados.every(Boolean)).toBe(true)
 }).pipe(withCompaction({llm:simulacion.llmLayer,provider:wide(40000,4000)}))
},60000)
