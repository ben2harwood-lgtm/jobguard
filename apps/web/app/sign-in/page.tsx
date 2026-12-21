import { inBuilderApp } from "../plans/builder-app";
import { IdentitySignIn } from "./sign-in";
export const dynamic="force-dynamic";
export default function SignInPage(){return <IdentitySignIn plansLink={!inBuilderApp()}/>;}
