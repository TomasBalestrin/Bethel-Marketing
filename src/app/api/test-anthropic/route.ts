import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@/lib/supabase/server'
import { prisma } from '@/lib/prisma'

// Diagnóstico: diz se a chave da Anthropic está configurada e se a conta
// ainda responde (crédito, limite, modelo). Nunca devolve a chave — só o
// prefixo e o tamanho, o suficiente para ver se é um placeholder.
export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return Response.json({ error: 'Não autorizado' }, { status: 401 })

  const dbUser = await prisma.user.findUnique({ where: { id: user.id } })
  if (dbUser?.role !== 'ADMIN') return Response.json({ error: 'Acesso negado' }, { status: 403 })

  const key = process.env.ANTHROPIC_API_KEY
  if (!key) {
    return Response.json({ chave: '❌ ausente', diagnostico: 'ANTHROPIC_API_KEY não está nas variáveis de ambiente deste deploy.' })
  }

  const info = { chave: '✅ definida', prefixo: key.slice(0, 11), tamanho: key.length }

  try {
    const client = new Anthropic({ apiKey: key })
    const r = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'responda apenas: ok' }],
    })
    return Response.json({ ...info, api: '✅ respondeu', modelo: r.model, diagnostico: 'Chave e crédito OK — o erro de geração tem outra causa (veja os logs da função).' })
  } catch (e) {
    const status = typeof e === 'object' && e !== null && 'status' in e ? (e as { status: unknown }).status : null
    const msg = e instanceof Error ? e.message : String(e)
    return Response.json({ ...info, api: '❌ falhou', status, erro: msg.slice(0, 500) })
  }
}
