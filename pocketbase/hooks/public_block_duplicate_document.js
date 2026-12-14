/**
 * Trava de CNPJ/CPF duplicado no cadastro público de empresas.
 * Bloqueia o registro se o documento (CNPJ/CPF) informado já existir em:
 * - tenants.document (empresa já registrada no LocWebPro)
 * - settings.company_document (configuração da empresa)
 * Mensagem clara + direcionamento para a página de login.
 *
 * IMPORTANTE (JSVM deste projeto): helpers vão DENTRO do callback do routerAdd,
 * arquivo autocontido — não usar load('lib/...').
 */
onRecordCreateRequest((e) => {
  if (e.collection.name !== 'tenants') {
    e.next()
    return
  }

  const rawDoc = e.record.getString('document') || ''
  const digits = rawDoc.replace(/\D/g, '')
  if (!digits || digits.length < 11) {
    // Sem documento válido informado: segue o fluxo normal
    e.next()
    return
  }

  const msg =
    'Este CNPJ/CPF já está cadastrado no LocWebPro. Não é permitido criar um novo cadastro com o mesmo documento. Faça login com sua conta existente.'

  try {
    const tenants = $app.findRecordsByFilter('tenants', 'document != ""', '', 0, 0)
    for (let i = 0; i < tenants.length; i++) {
      const t = tenants[i].getString('document').replace(/\D/g, '')
      if (t === digits) {
        throw new BadRequestError(msg)
      }
    }
  } catch (err) {
    if (err instanceof BadRequestError) throw err
    $app
      .logger()
      .warn(
        'public_block_duplicate_document: falha ao ler tenants',
        'err',
        err.message || String(err),
      )
  }

  try {
    const settingsList = $app.findRecordsByFilter('settings', 'company_document != ""', '', 0, 0)
    for (let i = 0; i < settingsList.length; i++) {
      const s = settingsList[i].getString('company_document').replace(/\D/g, '')
      if (s === digits) {
        throw new BadRequestError(msg)
      }
    }
  } catch (err) {
    if (err instanceof BadRequestError) throw err
    $app
      .logger()
      .warn(
        'public_block_duplicate_document: falha ao ler settings',
        'err',
        err.message || String(err),
      )
  }

  e.next()
}, 'tenants')
