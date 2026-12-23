// Installer packaging. Default builds the production continuation (updates OpenWizard 1.x in place).
// Set OPENWIZARD_VARIANT=next (or OPENWIZARD_NEXT=1) to build the side-by-side "openwizard-next" test variant.
const brand = require('./shared/brand.json')
const { buildElectronBuilderConfig } = require('./dist/shared/packaging.js')

module.exports = buildElectronBuilderConfig(brand, process.env)
