/**
 * Recuperação de acesso LocWebPro.
 * POST /backend/v1/public/recover-password  { email }
 *
 * - Procura o usuário pelo e-mail informado.
 * - Se NÃO existir: responde sucesso genérico e NÃO envia nada (nunca revela existência).
 * - Se existir: gera senha provisória, grava com must_change_password = true
 *   (força o redirect para a troca de senha) e envia por e-mail o valor da senha provisória.
 */
routerAdd('POST', '/backend/v1/public/recover-password', (e) => {
  const body = e.requestInfo().body || {}
  const emailRaw = (body.email || '').trim().toLowerCase()
  if (!emailRaw || emailRaw.indexOf('@') < 1) {
    return e.badRequestError('Informe um e-mail válido.')
  }

  // Resposta genérica padrão (não revela existência do e-mail)
  const genericOk = function () {
    return e.json(200, {
      success: true,
      message:
        'Se o e-mail informado estiver cadastrado no LocWebPro, você receberá uma senha provisória em instantes. Verifique sua caixa de entrada (e o spam).',
    })
  }

  let user = null
  try {
    user = $app.findAuthRecordByEmail('users', emailRaw)
  } catch (_) {
    user = null
  }
  if (!user) {
    return genericOk()
  }

  // Usuário existente: gera senha provisória legível (letras + dígitos)
  function generateTempPassword() {
    var letters = 'abcdefghjkmnpqrstuvwxyz'
    var upper = 'ABCDEFGHJKMNPQRSTUVWXYZ'
    var digits = '23456789'
    var all = letters + upper + digits
    var out = ''
    for (var i = 0; i < 6; i++) out += letters.charAt($security.randomInt(0, letters.length))
    out += upper.charAt($security.randomInt(0, upper.length))
    for (var j = 0; j < 3; j++) out += digits.charAt($security.randomInt(0, digits.length))
    // embaralhar para não deixar padrão previsível
    var arr = out.split('')
    for (var k = arr.length - 1; k > 0; k--) {
      var n = $security.randomInt(0, k + 1)
      var tmp = arr[k]
      arr[k] = arr[n]
      arr[n] = tmp
    }
    return arr.join('')
  }

  var tempPassword = generateTempPassword()

  try {
    user.setPassword(tempPassword)
    user.set('must_change_password', true)
    $app.save(user)
  } catch (err) {
    $app
      .logger()
      .error(
        'recover_password: falha ao gravar senha provisória',
        'err',
        err.message || String(err),
      )
    return e.badRequestError('Não foi possível gerar a senha provisória. Tente novamente.')
  }

  // Envia o e-mail com a senha provisória (sender padrão do app = LocWebPro)
  try {
    var settings = $app.settings()
    var senderAddress = settings.meta.senderAddress
    var senderName = settings.meta.senderName || 'LocWebPro'
    var message = new MailerMessage({
      from: { address: senderAddress, name: senderName },
      to: [{ address: emailRaw }],
      subject: 'Recuperação de acesso — LocWebPro',
      html:
        '<p>Olá' +
        (user.getString('name') ? ', <strong>' + user.getString('name') + '</strong>' : '') +
        '!</p>' +
        '<p>Recebemos uma solicitação de recuperação de acesso ao LocWebPro.</p>' +
        '<p>Sua senha provisória é:</p>' +
        '<p style="font-size:22px;letter-spacing:2px;font-weight:bold;">' +
        tempPassword +
        '</p>' +
        '<p>Ao entrar com ela no sistema, você será direcionado automaticamente para a tela de troca de senha.</p>' +
        '<p style="color:#888;font-size:12px;">Se você não solicitou esta recuperação, ignore este e-mail e sua senha continuará a mesma.</p>',
    })
    $app.newMailClient().send(message)
  } catch (errMail) {
    // Não falha a requisição nem revela detalhes: apenas registra
    $app
      .logger()
      .error('recover_password: falha ao enviar e-mail', 'err', errMail.message || String(errMail))
  }

  return genericOk()
})
