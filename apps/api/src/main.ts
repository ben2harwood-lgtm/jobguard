import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { parseApiEnvironment } from "@jobguard/config";
import { AppModule } from "./app.module.js";
import { configureOpenApi, servesOpenApi } from "./bootstrap.js";
import { apiListenHost } from "./listen-host.js";
import { RedactingLogger } from "./safe-logging.js";

const logger = new RedactingLogger();
try {
  const port = parseApiEnvironment(process.env).API_PORT;
  const host = apiListenHost(process.env);
  const app = await NestFactory.create(AppModule, { logger, abortOnError: false });
  if (servesOpenApi(process.env)) configureOpenApi(app);
  if (host === undefined) await app.listen(port);
  else await app.listen(port, host);
} catch {
  logger.error("SERVER_START_FAILED");
  process.exit(1);
}
