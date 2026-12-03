'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { prisma } from '@/lib/prisma'
import { generateSiteHTML } from '@/lib/claude'
import { deleteVercelProject } from '@/lib/vercel-deploy'
import { formSchema } from '@/types'
import slugify from 'slugify'

type Result<T = void> =
  | { success: true; data: T }
  | { success: false; error: string }

async function getAuthUser() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return user
}

// Prisma ignora campos `undefined` no update (não altera a coluna). Para que
// remover uma foto/campo opcional realmente limpe o valor salvo, convertemos
// undefined -> null (todas as colunas opcionais do Site são anuláveis).
function nullifyUndefined<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(
    Object.entries(obj).map(([k, v]) => [k, v === undefined ? null : v])
  ) as T
}

async function ensureUniqueSlug(base: string, excludeId?: string): Promise<string> {
  let slug = base
  let count = 0
  while (true) {
    const existing = await prisma.site.findUnique({ where: { slug } })
    if (!existing || existing.id === excludeId) break
    count++
    slug = `${base}-${count}`
  }
  return slug
}

export async function saveSite(data: unknown, siteId?: string): Promise<Result<{ id: string }>> {
  const user = await getAuthUser()
  if (!user) return { success: false, error: 'Não autorizado' }

  const parsed = formSchema.safeParse(data)
  if (!parsed.success) {
    // Sem isto, o motivo real some e fica impossível saber qual campo reprovou.
    const campos = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'formulário'}: ${i.message}`)
      .slice(0, 3)
    console.error('saveSite validação falhou:', parsed.error.issues)
    return { success: false, error: `Dados inválidos. ${campos.join(' | ')}` }
  }

  const { depoimentos: depoimentosRaw, resultados: resultadosRaw, fotosProfissionais: fotosProfissionaisRaw, servicos, registros, ...siteFields } = parsed.data
  // Descarta slots vazios (adicionados mas não preenchidos)
  const depoimentos = depoimentosRaw.filter(
    (d) => (d.imagemUrl?.trim() || '') !== '' || (d.videoUrl?.trim() || '') !== ''
  )
  const resultados = resultadosRaw.filter(
    (r) => (r.imagemUrl?.trim() || '') !== '' || (r.videoUrl?.trim() || '') !== ''
  )
  const fotosProfissionais = fotosProfissionaisRaw?.filter(
    (f) => (f.imagemUrl?.trim() || '') !== ''
  ) || []
  const dbUser =
    (await prisma.user.findFirst({ where: { OR: [{ id: user.id }, { email: user.email! }] } })) ??
    (await prisma.user.create({ data: { id: user.id, email: user.email!, name: user.user_metadata?.name || user.email! } }))
  const isAdmin = dbUser?.role === 'ADMIN'

  try {
    // Edit existing site (by siteId)
    if (siteId) {
      const existing = await prisma.site.findUnique({ where: { id: siteId } })
      if (existing) {
        await prisma.depoimento.deleteMany({ where: { siteId: existing.id } })
        await prisma.resultado.deleteMany({ where: { siteId: existing.id } })
        await prisma.servico.deleteMany({ where: { siteId: existing.id } })
        await prisma.registroProfissional.deleteMany({ where: { siteId: existing.id } })
        await prisma.fotoProfissional.deleteMany({ where: { siteId: existing.id } })
        await prisma.site.update({
          where: { id: existing.id },
          data: {
            ...nullifyUndefined(siteFields),
            status: 'DRAFT',
            htmlGerado: null,
            geracoesCount: 0,
            depoimentos: { create: depoimentos },
            resultados: { create: resultados },
            servicos: { create: servicos.map((s, i) => ({ ...s, ordem: i })) },
            registros: { create: registros },
            fotosProfissionais: { create: fotosProfissionais },
          },
        })
        revalidatePath('/dashboard')
        return { success: true, data: { id: existing.id } }
      }
    }

    // Regular user: upsert by userId
    if (!isAdmin) {
      const existing = await prisma.site.findFirst({ where: { userId: user.id } })
      if (existing) {
        await prisma.depoimento.deleteMany({ where: { siteId: existing.id } })
        await prisma.resultado.deleteMany({ where: { siteId: existing.id } })
        await prisma.servico.deleteMany({ where: { siteId: existing.id } })
        await prisma.registroProfissional.deleteMany({ where: { siteId: existing.id } })
        await prisma.fotoProfissional.deleteMany({ where: { siteId: existing.id } })
        await prisma.site.update({
          where: { id: existing.id },
          data: {
            ...nullifyUndefined(siteFields),
            status: 'DRAFT',
            htmlGerado: null,
            geracoesCount: 0,
            depoimentos: { create: depoimentos },
            resultados: { create: resultados },
            servicos: { create: servicos.map((s, i) => ({ ...s, ordem: i })) },
            registros: { create: registros },
            fotosProfissionais: { create: fotosProfissionais },
          },
        })
        revalidatePath('/dashboard')
        return { success: true, data: { id: existing.id } }
      }
    }

    // Admin without siteId, or new regular user: create
    const site = await prisma.site.create({
      data: {
        ...nullifyUndefined(siteFields),
        userId: user.id,
        depoimentos: { create: depoimentos },
        resultados: { create: resultados },
        servicos: { create: servicos.map((s, i) => ({ ...s, ordem: i })) },
        registros: { create: registros },
        fotosProfissionais: { create: fotosProfissionais },
      },
    })

    revalidatePath('/dashboard')
    return { success: true, data: { id: site.id } }
  } catch (e) {
    console.error('saveSite error:', e)
    return { success: false, error: 'Erro ao salvar dados' }
  }
}

export async function generateSite(siteId: string): Promise<Result> {
  const user = await getAuthUser()
  if (!user) return { success: false, error: 'Não autorizado' }

  const site = await prisma.site.findUnique({
    where: { id: siteId },
    include: { depoimentos: true, resultados: true, servicos: { orderBy: { ordem: 'asc' } }, registros: true, fotosProfissionais: true },
  })

  if (!site) return { success: false, error: 'Site não encontrado' }

  const dbUser = await prisma.user.findUnique({ where: { id: user.id } })
  const isAdmin = dbUser?.role === 'ADMIN'
  if (!isAdmin && site.userId !== user.id) return { success: false, error: 'Acesso negado' }

  await prisma.site.update({ where: { id: siteId }, data: { status: 'GENERATING' } })

  try {
    const html = await generateSiteHTML({ ...site, depoimentos: site.depoimentos, resultados: site.resultados, servicos: site.servicos, registros: site.registros, fotosProfissionais: site.fotosProfissionais, totalClientesLabel: site.totalClientesLabel ?? null, siteUrl: site.subdomain ?? null })

    await prisma.site.update({
      where: { id: siteId },
      data: {
        htmlGerado: html,
        status: 'PREVIEW',
        geracoesCount: { increment: 1 },
      },
    })

    revalidatePath('/dashboard/preview')
    return { success: true, data: undefined }
  } catch (e) {
    console.error('generateSite error:', e)
    await prisma.site.update({ where: { id: siteId }, data: { status: 'ERROR' } })
    return { success: false, error: describeGenerateError(e) }
  }
}

// O erro real da IA ficava escondido atrás de uma mensagem genérica, o que
// tornava impossível distinguir "faltou crédito" de "chave errada" ou
// "timeout". Traduzimos as falhas conhecidas da API da Anthropic para um
// texto que diz o que fazer.
function describeGenerateError(e: unknown): string {
  const status = typeof e === 'object' && e !== null && 'status' in e ? Number((e as { status: unknown }).status) : null
  const raw = e instanceof Error ? e.message : String(e)

  if (!process.env.ANTHROPIC_API_KEY) {
    return 'ANTHROPIC_API_KEY não está configurada no ambiente. Adicione a chave nas variáveis da Vercel e refaça o deploy.'
  }
  if (status === 401) return 'Chave da API da Anthropic inválida ou revogada (401). Gere uma nova chave e atualize ANTHROPIC_API_KEY.'
  if (status === 403) return 'Chave da API da Anthropic sem permissão (403). Verifique a organização/workspace da chave.'
  if (status === 400 && /credit|balance/i.test(raw)) {
    return 'Sem crédito na conta da Anthropic. Adicione crédito em console.anthropic.com > Billing.'
  }
  if (status === 429) return 'Limite de uso da Anthropic atingido (429) — pode ser rate limit ou crédito/limite de gasto esgotado. Veja Billing e Limits no console.'
  if (status === 404 && /model/i.test(raw)) return 'Modelo indisponível para esta chave (404). Confira o nome do modelo e o acesso da conta.'
  if (status !== null && status >= 500) return 'A API da Anthropic falhou temporariamente (' + status + '). Tente novamente em alguns minutos.'
  if (/timed? ?out|ETIMEDOUT|aborted/i.test(raw)) {
    return 'A geração passou do tempo limite da função serverless. Tente novamente; se repetir, o site tem conteúdo demais para uma única geração.'
  }
  return 'Erro ao gerar site com IA: ' + raw.slice(0, 300)
}

export async function publishSite(siteId: string): Promise<Result<{ url: string }>> {
  const user = await getAuthUser()
  if (!user) return { success: false, error: 'Não autorizado' }

  const site = await prisma.site.findUnique({ where: { id: siteId } })
  if (!site) return { success: false, error: 'Site não encontrado' }

  const dbUser = await prisma.user.findUnique({ where: { id: user.id } })
  const isAdmin = dbUser?.role === 'ADMIN'
  if (!isAdmin && site.userId !== user.id) return { success: false, error: 'Acesso negado' }

  if (!site.htmlGerado) return { success: false, error: 'Gere o site antes de publicar' }

  const baseSlug = slugify(site.nomeNegocio, { lower: true, strict: true })
  const slug = site.slug ?? (await ensureUniqueSlug(baseSlug, siteId))
  const appDomain = process.env.MENTOR_DOMAIN
    || (process.env.NEXT_PUBLIC_APP_URL ? new URL(process.env.NEXT_PUBLIC_APP_URL).hostname : null)
  const subdomain = appDomain ? `https://${slug}.${appDomain}` : null

  await prisma.site.update({
    where: { id: siteId },
    data: {
      status: 'PUBLISHED',
      slug,
      subdomain,
    },
  })

  revalidatePath('/dashboard')
  revalidatePath('/dashboard/preview')
  revalidatePath('/admin')

  return { success: true, data: { url: subdomain ?? `/${slug}` } }
}

export async function resetSiteForTesting(siteId: string): Promise<void> {
  const user = await getAuthUser()
  if (!user) return

  const dbUser = await prisma.user.findUnique({ where: { id: user.id } })
  if (dbUser?.role !== 'ADMIN') return

  // Delete only the DB record — Vercel project stays live
  await prisma.depoimento.deleteMany({ where: { siteId } })
  await prisma.site.delete({ where: { id: siteId } })

  revalidatePath('/dashboard')
}

export async function removeSite(siteId: string): Promise<Result> {
  const user = await getAuthUser()
  if (!user) return { success: false, error: 'Não autorizado' }

  const dbUser = await prisma.user.findUnique({ where: { id: user.id } })
  if (dbUser?.role !== 'ADMIN') return { success: false, error: 'Acesso negado' }

  const site = await prisma.site.findUnique({ where: { id: siteId } })
  if (!site) return { success: false, error: 'Site não encontrado' }

  if (site.vercelProjectId) {
    try {
      await deleteVercelProject(site.vercelProjectId)
    } catch (e) {
      console.warn('Aviso: não foi possível deletar projeto no Vercel', e)
    }
  }

  await prisma.site.update({
    where: { id: siteId },
    data: {
      status: 'DRAFT',
      slug: null,
      subdomain: null,
      vercelProjectId: null,
      vercelUrl: null,
      htmlGerado: null,
      geracoesCount: 0,
    },
  })

  revalidatePath('/admin')
  return { success: true, data: undefined }
}

// Exclui o site DEFINITIVAMENTE (registro + relações em cascata) e, se houver,
// o projeto no Vercel. Se estiver publicado, o endereço sai do ar.
export async function deleteSite(siteId: string): Promise<Result> {
  const user = await getAuthUser()
  if (!user) return { success: false, error: 'Não autorizado' }

  const site = await prisma.site.findUnique({ where: { id: siteId } })
  if (!site) return { success: false, error: 'Site não encontrado' }

  const dbUser = await prisma.user.findUnique({ where: { id: user.id } })
  const isAdmin = dbUser?.role === 'ADMIN'
  if (!isAdmin && site.userId !== user.id) return { success: false, error: 'Acesso negado' }

  if (site.vercelProjectId) {
    try {
      await deleteVercelProject(site.vercelProjectId)
    } catch (e) {
      console.warn('Aviso: não foi possível deletar projeto no Vercel', e)
    }
  }

  try {
    await prisma.site.delete({ where: { id: siteId } })
  } catch (e) {
    console.error('deleteSite error:', e)
    return { success: false, error: 'Erro ao excluir o site' }
  }

  revalidatePath('/dashboard')
  revalidatePath('/admin')
  return { success: true, data: undefined }
}

export async function saveRastreamento(siteId: string, data: {
  metaPixelId?: string
  metaPixelToken?: string
  gtmId?: string
}): Promise<Result> {
  const user = await getAuthUser()
  if (!user) return { success: false, error: 'Não autorizado' }

  const site = await prisma.site.findUnique({ where: { id: siteId } })
  if (!site) return { success: false, error: 'Site não encontrado' }

  const dbUser = await prisma.user.findUnique({ where: { id: user.id } })
  const isAdmin = dbUser?.role === 'ADMIN'
  if (!isAdmin && site.userId !== user.id) return { success: false, error: 'Acesso negado' }

  await prisma.site.update({
    where: { id: siteId },
    data: {
      metaPixelId: data.metaPixelId?.trim() || null,
      metaPixelToken: data.metaPixelToken?.trim() || null,
      gtmId: data.gtmId?.trim() || null,
    },
  })

  revalidatePath('/dashboard/rastreamento')
  return { success: true, data: undefined }
}
