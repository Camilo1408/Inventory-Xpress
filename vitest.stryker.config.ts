import base from "./vitest.config";

// Solo las pruebas que cuidan la lógica que muta Stryker (stryker.config.mjs): así una
// corrida completa tarda minutos y no horas.
//
// Sin globalSetup: cada proceso de Stryker borraría la base plantilla de los demás. La crea
// antes `pnpm test:mutation`, al correr una vez estas mismas pruebas.
const config = {
  ...base,
  test: {
    ...base.test,
    globalSetup: [],
    include: [
      "src/lib/__tests__/{stock,stock.property,daily-close,bottle,dates,permissions,quantity}.test.ts",
      "src/lib/__tests__/daily-opening.db.test.ts",
    ],
  },
};

export default config;
