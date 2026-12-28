import { INestApplication } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { v2FeatureMode } from "@jobguard/core";

export const configureOpenApi = (app: INestApplication): object => {
  const config = new DocumentBuilder().setTitle("Complete Works API").setVersion("0.0.0").build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup("openapi", app, document);
  return document;
};

/** PH-1: the public pilot doesn't publish the API schema page (Swagger routes sit outside the Nest guards). */
export const servesOpenApi = (env: Readonly<Record<string, string | undefined>>): boolean => v2FeatureMode(env) !== "pilot";
