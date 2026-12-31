# Identidade do OpenWizard

A marca é escrita **OpenWizard** (O e W maiúsculos); o identificador técnico é `openwizard`, em minúsculas. Tudo que identifica o produto sai de um arquivo só.

## Fonte única: `shared/brand.json`

| Campo | Uso |
|---|---|
| `id` | identificador técnico: chaves de `localStorage` (`openwizard.theme` etc.), nomes de arquivo |
| `name` | nome exibido: título da página e da janela, mensagens |
| `description` | descrição curta do produto |
| `envPrefix` | prefixo das variáveis de ambiente (`OPENWIZARD_HOME`, `OPENWIZARD_PORT`, `OPENWIZARD_FAKE_RECORDING`…) |
| `cli` | nome do comando no terminal (`openwizard serve`, `openwizard pair`) |
| `appId` | AppUserModelID do Windows |
| `dataDir` | nome da pasta de dados dentro da pasta de apps do sistema (`openwizard-next`, nome que ficou da reescrita: mudar faria o app procurar os dados em outro lugar) |
| `port` / `devPort` | motor local (4420) / servidor de dev do Vite (5290) |
| `homepage` | https://openwizard.site |
| `icon` | SVG do ícone (`ui/public/icon.svg`) |
| `releases` | dono e nome do repositório público no GitHub, onde saem as versões |

`shared/brand.ts` exporta o JSON tipado como `BRAND`. O motor e a interface importam `BRAND`; `vite.config.ts` troca `%BRAND_NAME%` no `ui/index.html` e usa as portas; o desktop lê `shared/brand.json` com `require`.

## Editados à mão

`package.json` (`name`, `description`), `package-lock.json` (`name`), `LICENSE`, `ui/public/icon.svg`, README e `docs/`.

## Como trocar o nome

Editar `id`, `name`, `envPrefix`, `cli`, `appId` e `dataDir` no manifesto, depois os arquivos editados à mão. Trocar o `id` muda as chaves de `localStorage` (as escolhas recomeçam); trocar `dataDir` muda a pasta de dados (aponte `<PREFIXO>_HOME` para a anterior se quiser reaproveitar).
