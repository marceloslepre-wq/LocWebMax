routerAdd(
  'POST',
  '/backend/v1/payments/{paymentId}/regenerate-pix',
  (e) => {
    var paymentId = e.request.pathValue('paymentId')
    var userId = e.auth ? e.auth.id : ''
    if (!userId) return e.unauthorizedError('auth required')

    var payment = null
    try {
      payment = $app.findRecordById('payments', paymentId)
    } catch (_) {
      return e.notFoundError('Pagamento nao encontrado')
    }

    if (payment.getString('status') !== 'Pendente') {
      return e.badRequestError('So e possivel regenerar PIX de cobrancas pendentes.')
    }

    var accessToken = $secrets.get('MERCADO_PAGO_ACCESS_TOKEN') || ''
    if (!accessToken) {
      return e.json(500, { error: 'Mercado Pago not configured' })
    }

    var amount = payment.get('amount')
    var description = payment.getString('description') || 'Cobranca'
    var rentalId = payment.getString('rental_id')
    var payerEmail = payment.getString('payer_email') || ''

    if (payerEmail) {
      var str = String(payerEmail).trim()
      var atIdx = str.lastIndexOf('@')
      if (atIdx > 0) {
        var local = str
          .substring(0, atIdx)
          .trim()
          .replace(/^[.\s_-]+|[.\s_-]+$/g, '')
          .replace(/\.{2,}/g, '.')
        var domain = str
          .substring(atIdx + 1)
          .trim()
          .replace(/^[.\s]+|[.\s]+$/g, '')
        str = local && domain ? local + '@' + domain : (local + '@' + domain).replace(/^@|@$/g, '')
      }
      var emailRe =
        /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/
      if (emailRe.test(str.trim())) {
        payerEmail = str.trim()
      } else {
        payerEmail = ''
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

    var regenRental = null
    var regenCustomer = null
    try {
      regenRental = $app.findRecordById('rentals', rentalId)
      regenCustomer = $app.findRecordById('customers', regenRental.getString('customer_id'))
    } catch (_) {}
    var regenContract = regenRental ? regenRental.getString('contract_number') : ''
    var pixCliente = pixDadosCliente(regenCustomer)
    description = pixDescricaoComNome(description, regenContract, pixCliente.nomeCurto)

    var expirationDate = new Date(Date.now() + 30 * 60 * 1000)

    var paymentData = {
      transaction_amount: amount,
      description: description,
      payment_method_id: 'pix',
      external_reference: rentalId || '',
      date_of_expiration: expirationDate.toISOString(),
    }

    var siteUrl = $secrets.get('SITE_URL') || ''
    // CORREÇÃO (22/11/2026): o backend publicado fica em *.internal.goskip.dev, e a
    // antiga trava "indexOf('internal')" descartava o endereço: o Mercado Pago nunca
    // era avisado do pagamento. Agora usa MP_WEBHOOK_URL (endereço completo do
    // /backend/v1/payments/mp-webhook) ou, na falta dele, SITE_URL.
    var mpWebhookUrl = $secrets.get('MP_WEBHOOK_URL') || ''
    if (!mpWebhookUrl && /^https:\/\//.test(siteUrl)) {
      mpWebhookUrl = siteUrl.replace(/\/+$/, '') + '/backend/v1/payments/mp-webhook'
    }
    if (mpWebhookUrl) paymentData.notification_url = mpWebhookUrl

    if (payerEmail) {
      paymentData.payer = { email: payerEmail }
    }
    pixAplicarDadosCliente(paymentData, pixCliente, regenContract, amount)

    var idempotencyKey =
      'mp-regen-' + paymentId + '-' + Date.now() + '-' + Math.random().toString(36).substring(2, 10)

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
      $app.logger().error('MP regenerate PIX failed', 'err', err.message || String(err))
      return e.json(502, { error: 'Falha ao conectar com o Mercado Pago.' })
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
          .error('MP regenerate PIX retry failed', 'err', errRetry.message || String(errRetry))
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
          'MP API error on regenerate',
          'statusCode',
          res.statusCode,
          'error',
          errText.substring(0, 500),
        )

      var regenUserMessage = 'Falha ao gerar novo PIX no Mercado Pago.'
      if (res.statusCode === 401 || res.statusCode === 403) {
        regenUserMessage = 'Erro de autenticacao com o Mercado Pago. Verifique as configuracoes.'
      } else if (res.statusCode === 422) {
        regenUserMessage = 'Dados invalidos para gerar o PIX. Verifique o valor e descricao.'
      }

      return e.json(res.statusCode, { error: regenUserMessage, detail: errText })
    }

    var mpPayment = res.json || {}
    var mpPaymentId = String(mpPayment.id || '')
    var pixQrCode = ''
    var pixCopyPaste = ''
    var pixExpiration = ''

    if (mpPayment.point_of_interaction && mpPayment.point_of_interaction.transaction_data) {
      pixQrCode = mpPayment.point_of_interaction.transaction_data.qr_code_base64 || ''
      pixCopyPaste = mpPayment.point_of_interaction.transaction_data.qr_code || ''
    }

    if (mpPayment.date_of_expiration) {
      pixExpiration = mpPayment.date_of_expiration
    } else {
      pixExpiration = expirationDate.toISOString()
    }

    if (!pixQrCode || !pixCopyPaste) {
      return e.json(502, { error: 'O Mercado Pago nao retornou os dados do QR Code PIX.' })
    }

    payment.set('mp_payment_id', mpPaymentId)
    payment.set('description', description)
    payment.set('pix_qr_code', pixQrCode)
    payment.set('pix_copy_paste', pixCopyPaste)
    payment.set('pix_expiration', pixExpiration)
    payment.set('status', 'Pendente')
    $app.save(payment)

    return e.json(200, {
      id: payment.id,
      status: 'Pendente',
      pix_qr_code: pixQrCode,
      pix_copy_paste: pixCopyPaste,
      pix_expiration: pixExpiration,
    })
  },
  $apis.requireAuth(),
)
