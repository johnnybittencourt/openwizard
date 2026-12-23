# Microsoft 365: registrar o aplicativo de login (uma vez)

O conector Microsoft 365 tem dois níveis no mesmo cartão:

1. **Base**: e-mail, agenda, conversas do Teams e arquivos (OneDrive/SharePoint) pelo Microsoft Graph, com o que a
   própria conta da pessoa consegue liberar. Precisa de um aplicativo público nosso registrado no Microsoft Entra.
2. **Completo**: o Work IQ (Copilot). Entra sozinho quando funcionar para a conta; não precisa de nada aqui.

Enquanto o identificador do aplicativo não estiver configurado, o nível base fica escondido e o conector usa só o Work IQ
(como antes). Não existe identificador "de exemplo": um identificador que não é nosso faz todo login falhar.

## Passos no portal (entra.microsoft.com)

1. **Applications → App registrations → New registration**.
   - Name: `OpenWizard`.
   - Supported account types: **Accounts in any organizational directory and personal Microsoft accounts**
     (a autoridade usada pelo app é `common`: contas de trabalho ou escola e contas pessoais).
   - Redirect URI: deixe em branco por enquanto e clique em **Register**.
2. **Authentication → Add a platform → Mobile and desktop applications**: marque
   `https://login.microsoftonline.com/common/oauth2/nativeclient` e salve.
3. Ainda em **Authentication**, em *Advanced settings*: **Allow public client flows = Yes** (é o login por código, sem
   segredo). Salve.
4. **API permissions → Add a permission → Microsoft Graph → Delegated permissions**, adicione:
   - `openid`, `profile`, `offline_access`, `User.Read`
   - `Mail.Read`, `Mail.Send`
   - `Calendars.Read`
   - `Chat.Read`
   - `ChannelMessage.Read.All` (só funciona onde alguém já liberou; o app nunca pede essa sozinho)
   - `Files.Read.All`, `Sites.Read.All`

   Não clique em "Grant admin consent": cada pessoa libera o que puder no próprio login. O que a conta não puder liberar
   fica desligado só naquele item, e o resto conecta.
5. **Certificates & secrets**: nada. O app é público e não tem segredo.
6. Copie o **Application (client) ID** da página *Overview*.

## Onde colocar o identificador

- Padrão do produto: `DEFAULT_M365_CLIENT_ID` em `shared/m365.ts` (vale para todo mundo na próxima versão).
- Por instalação: Configurações > Apps e navegador > Conectores > Avançado > *Aplicativo de login do Microsoft 365*.
- Para testes ou um servidor: a variável `OPENWIZARD_M365_CLIENT_ID` (ganha das duas acima).

## Como o conector usa

- Login por código (`microsoft.com/devicelogin`), pedindo primeiro todas as permissões acima menos
  `ChannelMessage.Read.All`. Se a conta recusar, pede um conjunto menor (um código novo), e no fim só o básico.
- Depois do login, cada permissão que ficou de fora é pedida de novo em silêncio com o token de renovação; se tiver sido
  liberada por outro caminho, liga. Isso se repete uma vez por dia e no botão "Verificar de novo".
- Tokens ficam só neste computador, em `connector-secrets.json` (selado com a chave do chaveiro do sistema), e se renovam
  sozinhos. Enviar e-mail sempre pede aprovação da pessoa na conversa.
- O Work IQ é tentado ao conectar, uma vez por dia (sem abrir login nenhum) e em "Verificar de novo". Quando funciona, o
  cartão passa de "Copilot completo: aguardando liberação da sua organização" para "Copilot completo ativo".
