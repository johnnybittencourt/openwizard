# Política de segurança

[English](../SECURITY.md)

## Como reportar uma vulnerabilidade

Não abra uma issue pública. Use o relatório privado de vulnerabilidade do GitHub (aba **Security → Report a vulnerability** do repositório) com:

- o que acontece e o impacto;
- passos para reproduzir (versão do OpenWizard, sistema operacional, provedor envolvido);
- se possível, uma sugestão de correção.

Nunca inclua chaves reais, tokens ou dados pessoais no relatório. Use valores falsos.

Respondemos o recebimento assim que possível, combinamos um prazo para a correção e damos o crédito no changelog, se você quiser.

## Versões cobertas

Só a versão final mais recente (`1.x`) recebe correções de segurança. Elas entram em `main` e saem na próxima versão; atualize o app para recebê-las.

## Resumo do modelo de ameaça

Esta seção descreve como a versão atual protege você e onde estão os limites.

- **A API local.** No app desktop, o motor só escuta em `127.0.0.1`. Com "Permitir na minha rede" ligado (vem desligado) e um projeto compartilhado, o app também abre uma porta de retransmissão. Ela só aceita endereços de rede privada e de VPN, leva mensagens criptografadas de ponta a ponta e não atende a API para a rede. Num servidor, `openwizard serve --host` pode abri-lo para a rede: aí cada aparelho entra com um link de pareamento de uso único, e o tráfego só é cifrado se houver HTTPS ou uma VPN na frente. Em qualquer caso, ele recusa `Host` diferente do dele (contra DNS rebinding), recusa `Origin` de outra página e manda uma CSP restrita. A interface não busca nada fora da origem do motor (fontes e ícones vão junto).
- **O token da API.** Cada execução do motor tem um token aleatório; toda chamada a `/api/*`, inclusive o stream de eventos, precisa dele no cabeçalho `Authorization`, comparado em tempo constante, ou leva 401. No desktop, a página recebe o token pela ponte; no navegador, o motor mostra uma vez um endereço com o token no fragmento (`#token=`), que a página guarda só naquela aba e apaga do endereço. O token não vai para log nem para os eventos. Detalhes na [ADR-039](DECISIONS.md).
- **O app desktop.** Janela isolada (`contextIsolation`, `sandbox`), links externos abrem no navegador do sistema. A página do próprio app só recebe a permissão de copiar para a área de transferência e a de mostrar avisos. Os sites abertos no navegador do painel, ou olhados por um agente, só recebem copiar e tela cheia: câmera, microfone, localização, leitura da área de transferência, notificações e abrir outro programa são sempre negados, sem perguntar, e eles não abrem arquivos deste computador.
- **Páginas de outro computador na janela do app.** A ponte com o computador pertence à página local. Uma lista única (`desktop/access.cjs`) diz quem pode chamar cada recurso, e o que não está nela não existe. Um projeto compartilhado por outra pessoa só troca o tema e volta para este computador. Um servidor que você pareou também usa o navegador do painel, só com páginas http(s) e em sessões separadas das suas, mas não captura a tela, não lê nem envia arquivos daqui e não mexe em atualizações, perfis ou na lista de servidores.
- **O agente no navegador.** Abrir um endereço, por qualquer ferramenta (navegar, nova aba, painel ou olhar uma página), segue a mesma aprovação por site. Logo antes de clicar, digitar ou enviar, o app confere se a página aberta ainda é do site aprovado; se não for, nada é feito e o agente precisa ler a página de novo. Pagar, enviar, apagar e digitar senhas sempre pergunta, mesmo em sites permitidos e com acesso total: o app lê na própria página o que o clique ou a tecla Enter apertaria.
- **O token de um agente.** Vale só para o chat dele e para as ferramentas que o app dá a ele. Pode ler e escrever nos outros chats do mesmo projeto, e criar ou rodar as rotinas desse projeto. As IAs para quem ele passa trabalho rodam no nível de acesso delas: quando uma tem mais acesso do que a IA que passa o trabalho, o app pergunta a você antes, uma vez por IA em cada chat. A resposta que volta para a IA que pediu não pergunta. Os chats sem projeto contam como um grupo só. O que ele anota sobre a pessoa vale em todos os projetos; o que anota sobre o trabalho fica no projeto dele. Ele nunca abre outro projeto nem as rotas do dono (aparelhos, chaves, conectores, contas, compartilhamento), nunca muda agentes e nunca responde a uma aprovação.
- **Pastas de outras pessoas.** Quando um projeto traz ajustes próprios para o Claude, o OpenCode ou o Gemini que rodam comandos ou liberam ações sozinhos, o app mostra quais são e pergunta se você confia na pasta para aquela IA; até lá, eles não carregam. As outras CLIs seguem as regras de confiança delas. Mostrar o estado do Git de uma pasta e criar um ponto de restauração nunca rodam um programa de conversão (filtro) que o próprio repositório indica, a não ser o Git LFS e o git-crypt; um commit, uma cópia de trabalho nova e voltar a um ponto de restauração ainda rodam, porque o Git precisa dele para guardar ou devolver os bytes certos.
- **Projetos compartilhados.** O convidado só lê o projeto dele, sem caminhos da máquina nem gastos do dono, e o acesso acaba na hora em que é retirado, também nas telas já abertas. O que ele pede às IAs do dono (com "Usar minhas IAs") roda sempre no nível que pergunta antes de agir, também quando uma IA passa o pedido a outra, e só o dono aprova. Nesse pedido a IA não usa o que é do dono: navegador, painel, terminal, bloco de notas e conectores; as notas e os cartões do projeto ela lê e só pode propor mudanças, que o dono aprova. Perguntas de uma IA que está rodando acima desse nível também são só do dono. Enquanto houver alguém no projeto, as IAs dele não recebem nem consultam a memória pessoal do dono. As IAs que um convidado empresta rodam na máquina dele sem ferramentas: não abrem arquivos nem rodam comandos, e o dono do projeto não tem como permitir isso de longe. Só entram provedores em que dá para desligar as ferramentas. Restaurar um backup não devolve acesso retirado depois dele.
- **Os dados.** Ficam numa pasta do usuário. Em todos os sistemas, menos no Windows, o app deixa os dados, as cópias, os chats e as notas abertos só para o seu usuário. As gravações de CLI usadas nos testes passam por uma limpeza de dados pessoais, e o gravador se recusa a salvar um arquivo que ainda tenha algo.

O que ele **não** protege: as mensagens vão para o provedor de cada agente, com a retenção dele; outro processo do mesmo usuário consegue ler a pasta de dados e as credenciais das próprias CLIs.
