routerAdd(
  'POST',
  '/backend/v1/payments/mp-create',
  (e) => {
    const body = e.requestInfo().body || {}
    const userId = e.auth ? e.auth.id : ''
    if (!userId) return e.unauthorizedError('auth required')

    var rentalId = body.rental_id || ''
    var amount = Number(body.amount || 0)
    var payerEmail = body.payer_email || ''
    var description = body.description || ''
    var renewalDays = Number(body.days || body.renewal_days || 0)

    if (!rentalId) {
      throw new BadRequestError('Dados invalidos', {
        rental_id: new ValidationError('required', 'Selecione uma locacao ativa.'),
      })
    }
    if (amount <= 0) {
      throw new BadRequestError('Dados invalidos', {
        amount: new ValidationError(
          'invalid_value',
          'O valor deve ser maior que zero (R$ 0,00 não permitido).',
        ),
      })
    }

    var rental = null
    try {
      rental = $app.findRecordById('rentals', rentalId)
    } catch (_) {
      throw new BadRequestError('Dados invalidos', {
        rental_id: new ValidationError('not_found', 'Locacao nao encontrada.'),
      })
    }

    var existingPending = []
    try {
      existingPending = $app.findRecordsByFilter(
        'payments',
        'rental_id = "' + rentalId + '" && status = "Pendente"',
        '-created',
        1,
        0,
      )
    } catch (_) {}

    if (existingPending.length > 0) {
      var existing = existingPending[0]
      return e.json(200, {
        duplicate: true,
        message: 'Ja existe uma cobranca pendente para esta locacao.',
        existing_payment: {
          id: existing.id,
          amount: existing.get('amount'),
          status: 'Pendente',
          description: existing.getString('description'),
        },
      })
    }

    var contractNumber = rental.getString('contract_number') || rentalId.substring(0, 8)
    var tenantId = rental.getString('tenant_id') || ''

    var customer = null
    try {
      customer = $app.findRecordById('customers', rental.getString('customer_id'))
    } catch (_) {}
    if (!payerEmail && customer) {
      payerEmail = customer.getString('email') || ''
    }

    function sanitizePayerEmail(raw) {
      if (!raw) return ''
      var str = String(raw).trim()
      if (!str) return ''
      var atIdx = str.lastIndexOf('@')
      if (atIdx > 0) {
        var local = str.substring(0, atIdx).trim()
        var domain = str.substring(atIdx + 1).trim()
        local = local.replace(/^[.\s_-]+|[.\s_-]+$/g, '')
        local = local.replace(/\.{2,}/g, '.')
        domain = domain.replace(/^[.\s]+|[.\s]+$/g, '')
        if (local && domain) {
          str = local + '@' + domain
        } else {
          str = (local + '@' + domain).replace(/^@|@$/g, '')
        }
      }
      return str.trim()
    }

    function isValidPayerEmail(str) {
      if (!str) return false
      var re =
        /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/
      return re.test(str.trim())
    }

    if (payerEmail) {
      payerEmail = sanitizePayerEmail(payerEmail)
      if (payerEmail && !isValidPayerEmail(payerEmail)) {
        throw new BadRequestError('Dados invalidos', {
          payer_email: new ValidationError(
            'invalid_email',
            'O e-mail do cliente está inválido e precisa ser corrigido no cadastro.',
          ),
        })
      }
    }

    // NOME DO CLIENTE NO EXTRATO (07/12/2026): o extrato do Mercado Pago mostrava só o
    // número do contrato na "Descrição da venda". Estas funções colocam o nome do cliente
    // na descrição e enviam nome e CPF/CNPJ do pagador ao Mercado Pago.
    // A palavra "Renovação" é mantida (payment_approved_renewal.js depende dela).
    var pixCpfValido = function (c) {
      if (!/^\d{11}$/.test(c) || /^(\d)\1{10}$/.test(c)) return false
      var s = 0
      var i
      for (i = 0; i < 9; i++) s += Number(c.charAt(i)) * (10 - i)
      if (((s * 10) % 11) % 10 !== Number(c.charAt(9))) return false
      s = 0
      for (i = 0; i < 10; i++) s += Number(c.charAt(i)) * (11 - i)
      return ((s * 10) % 11) % 10 === Number(c.charAt(10))
    }
    var pixCnpjValido = function (c) {
      if (!/^\d{14}$/.test(c) || /^(\d)\1{13}$/.test(c)) return false
      function dig(n) {
        var w =
          n === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
        var s = 0
        for (var i = 0; i < n; i++) s += Number(c.charAt(i)) * w[i]
        var r = s % 11
        return r < 2 ? 0 : 11 - r
      }
      return dig(12) === Number(c.charAt(12)) && dig(13) === Number(c.charAt(13))
    }
    var pixDadosCliente = function (customer) {
      var d = {
        nomeCurto: '',
        firstName: '',
        lastName: '',
        identification: null,
      }
      if (!customer) return d
      var full = ''
      try {
        full = String(customer.getString('name') || '')
      } catch (_) {}
      full = full.replace(/\s+/g, ' ').trim()
      if (full) {
        var parts = full.split(' ')
        d.firstName = parts[0]
        d.lastName = parts.slice(1).join(' ')
        var curto = full
        if (curto.length > 30 && parts.length > 1) curto = parts[0] + ' ' + parts[parts.length - 1]
        d.nomeCurto = curto.substring(0, 30).trim()
      }
      var doc = ''
      try {
        doc = String(customer.getString('document') || '').replace(/\D/g, '')
      } catch (_) {}
      if (pixCpfValido(doc)) d.identification = { type: 'CPF', number: doc }
      else if (pixCnpjValido(doc)) d.identification = { type: 'CNPJ', number: doc }
      return d
    }
    var pixDescricaoComNome = function (base, contractNumber, nome) {
      var desc = String(base || '')
        .replace(/\s+/g, ' ')
        .trim()
      if (!nome) return desc
      if (desc.toLowerCase().indexOf(String(nome).toLowerCase()) !== -1) return desc
      if (/renova/i.test(desc) && contractNumber) {
        var cn = String(contractNumber)
        var prefixos = ['Locação ', 'Locacao ', 'Contrato ']
        for (var p = 0; p < prefixos.length; p++) {
          desc = desc.split(prefixos[p] + cn).join(cn)
        }
      }
      var espaco = 60 - desc.length - 3
      if (espaco < 3) return desc
      var nomeUsar = String(nome)
      if (nomeUsar.length > espaco) {
        var primeiro = nomeUsar.split(' ')[0]
        nomeUsar = primeiro.length <= espaco ? primeiro : primeiro.substring(0, espaco)
      }
      return desc + ' - ' + nomeUsar.trim()
    }
    var pixAplicarDadosCliente = function (paymentData, dados, contractNumber, amount) {
      if (!dados || !dados.firstName) return
      if (paymentData.payer && paymentData.payer.email) {
        paymentData.payer.first_name = dados.firstName
        if (dados.lastName) paymentData.payer.last_name = dados.lastName
        if (dados.identification) paymentData.payer.identification = dados.identification
      }
      var addPayer = { first_name: dados.firstName }
      if (dados.lastName) addPayer.last_name = dados.lastName
      paymentData.additional_info = {
        items: [
          {
            id: String(contractNumber || ''),
            title: paymentData.description,
            quantity: 1,
            unit_price: Number(amount),
          },
        ],
        payer: addPayer,
      }
    }
    // Se o Mercado Pago recusar os dados extras (ex.: CPF que ele não aceita), tenta de
    // novo só com o que era enviado antes, para nunca deixar de gerar o PIX.
    var pixSemDadosExtras = function (paymentData) {
      var copia = JSON.parse(JSON.stringify(paymentData))
      delete copia.additional_info
      if (copia.payer) copia.payer = { email: copia.payer.email }
      return copia
    }
    var pixTemDadosExtras = function (paymentData) {
      return !!(paymentData.additional_info || (paymentData.payer && paymentData.payer.first_name))
    }

    if (!description) {
      description = renewalDays
        ? 'Renovação ' + renewalDays + ' dias - Locação ' + contractNumber
        : 'Locacao ' + contractNumber
    }

    var pixCliente = pixDadosCliente(customer)
    description = pixDescricaoComNome(description, contractNumber, pixCliente.nomeCurto)

    var accessToken = $secrets.get('MERCADO_PAGO_ACCESS_TOKEN') || ''
    if (!accessToken) {
      return e.json(500, { error: 'Mercado Pago not configured' })
    }

    var siteUrl = $secrets.get('SITE_URL') || ''
    // CORREÇÃO (22/11/2026): o backend publicado fica em *.internal.goskip.dev, e a
    // antiga trava "indexOf('internal')" descartava o endereço: o Mercado Pago nunca
    // era avisado do pagamento. Agora usa MP_WEBHOOK_URL (endereço completo do
    // /backend/v1/payments/mp-webhook) ou, na falta dele, SITE_URL.
    var notificationUrl = $secrets.get('MP_WEBHOOK_URL') || ''
    if (!notificationUrl && /^https:\/\//.test(siteUrl)) {
      notificationUrl = siteUrl.replace(/\/+$/, '') + '/backend/v1/payments/mp-webhook'
    }

    // 24 hours expiration
    var expirationDate = new Date(Date.now() + 24 * 60 * 60 * 1000)

    var externalRef = JSON.stringify({
      rental_id: rentalId,
      tenant_id: tenantId,
      days: renewalDays || 30,
      contract_number: contractNumber,
    })

    var paymentData = {
      transaction_amount: amount,
      description: description,
      payment_method_id: 'pix',
      external_reference: externalRef,
      date_of_expiration: expirationDate.toISOString(),
    }

    if (notificationUrl) {
      paymentData.notification_url = notificationUrl
    }

    if (payerEmail) {
      paymentData.payer = { email: payerEmail }
    }
    pixAplicarDadosCliente(paymentData, pixCliente, contractNumber, amount)

    var idempotencyKey =
      'mp-create-' + rentalId + '-' + Date.now() + '-' + Math.random().toString(36).substring(2, 10)

    var res
    try {
      res = $http.send({
        url: 'https://api.mercadopago.com/v1/payments',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + accessToken,
          'X-Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(paymentData),
        timeout: 30,
      })
    } catch (err) {
      $app.logger().error('MP create PIX payment failed', 'err', err.message || String(err))
      return e.json(502, { error: 'Falha ao conectar com o Mercado Pago. Tente novamente.' })
    }
    if (
      res &&
      (res.statusCode === 400 || res.statusCode === 422) &&
      pixTemDadosExtras(paymentData)
    ) {
      $app
        .logger()
        .info('MP recusou dados do pagador; gerando PIX sem eles', 'statusCode', res.statusCode)
      try {
        res = $http.send({
          url: 'https://api.mercadopago.com/v1/payments',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + accessToken,
            'X-Idempotency-Key': idempotencyKey + '-r',
          },
          body: JSON.stringify(pixSemDadosExtras(paymentData)),
          timeout: 30,
        })
      } catch (errRetry) {
        $app
          .logger()
          .error('MP create PIX retry failed', 'err', errRetry.message || String(errRetry))
      }
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      var errText = ''
      try {
        errText = JSON.stringify(res.json)
      } catch (_) {
        errText = String(res.body || '')
      }
      $app
        .logger()
        .error(
          'MP API error on PIX creation',
          'statusCode',
          res.statusCode,
          'error',
          errText.substring(0, 500),
        )

      var userMessage = 'Falha ao gerar o PIX no Mercado Pago.'
      if (res.statusCode === 401 || res.statusCode === 403) {
        userMessage = 'Erro de autenticacao com o Mercado Pago. Verifique as configuracoes.'
      } else if (res.statusCode === 422) {
        userMessage = 'Dados invalidos para gerar o PIX. Verifique o valor e descricao.'
      }

      return e.json(res.statusCode, { error: userMessage, detail: errText })
    }

    var mpPayment = res.json || {}
    var mpPaymentId = String(mpPayment.id || '')
    var pixQrCode = ''
    var pixCopyPaste = ''
    var pixExpiration = ''

    if (mpPayment.point_of_interaction && mpPayment.point_of_interaction.transaction_data) {
      var txData = mpPayment.point_of_interaction.transaction_data
      pixQrCode = txData.qr_code_base64 || ''
      pixCopyPaste = txData.qr_code || ''
    }

    if (mpPayment.date_of_expiration) {
      pixExpiration = mpPayment.date_of_expiration
    } else {
      pixExpiration = expirationDate.toISOString()
    }

    if (!pixQrCode || !pixCopyPaste) {
      $app.logger().error('MP PIX response missing QR data', 'mpPaymentId', mpPaymentId)
      return e.json(502, {
        error: 'O Mercado Pago nao retornou os dados do QR Code PIX. Tente novamente.',
      })
    }

    var txResult = { duplicate: false, payment: null }

    $app.runInTransaction(function (txApp) {
      var pending = []
      try {
        pending = txApp.findRecordsByFilter(
          'payments',
          'rental_id = "' + rentalId + '" && status = "Pendente"',
          '-created',
          1,
          0,
        )
      } catch (_) {}

      if (pending.length > 0) {
        txResult.duplicate = true
        txResult.payment = pending[0]
        return
      }

      var paymentsCol = txApp.findCollectionByNameOrId('payments')
      var payment = new Record(paymentsCol)
      payment.set('rental_id', rentalId)
      payment.set('amount', amount)
      payment.set('payment_method', 'PIX')
      payment.set('status', 'Pendente')
      payment.set('mp_payment_id', mpPaymentId)
      payment.set('payer_email', payerEmail)
      payment.set('description', description)
      payment.set('pix_qr_code', pixQrCode)
      payment.set('pix_copy_paste', pixCopyPaste)
      payment.set('pix_expiration', pixExpiration)
      if (tenantId) payment.set('tenant_id', tenantId)
      txApp.save(payment)

      txResult.duplicate = false
      txResult.payment = payment
    })

    if (txResult.duplicate) {
      var dupPayment = txResult.payment
      return e.json(200, {
        duplicate: true,
        message: 'Ja existe uma cobranca pendente para esta locacao.',
        existing_payment: {
          id: dupPayment.id,
          amount: dupPayment.get('amount'),
          status: 'Pendente',
          description: dupPayment.getString('description'),
        },
      })
    }

    var savedPayment = txResult.payment

    return e.json(201, {
      id: savedPayment.id,
      mp_payment_id: mpPaymentId,
      amount: amount,
      status: 'Pendente',
      payment_method: 'PIX',
      description: description,
      pix_qr_code: pixQrCode,
      pix_copy_paste: pixCopyPaste,
      pix_expiration: pixExpiration,
    })
  },
  $apis.requireAuth(),
)
