import { request, type Result } from "./client.ts";
import type { Accepted, AcceptDraft, Done, InvitationLook, Me, ResetDraft, SignInDraft } from "./generated.ts";

/** The routes this console calls, by their operation ids in the API's document. */

/** `GET /auth/me`: who this browser is signed in as. */
export const me = (signal?: AbortSignal): Promise<Result<Me>> => request("Me", signal === undefined ? {} : { signal });

/** `POST /auth/sign-in`. */
export const signIn = (draft: SignInDraft): Promise<Result<Me>> => request("SignIn", { body: draft });

/** `POST /auth/sign-out`. */
export const signOut = (): Promise<Result<Done>> => request("SignOut");

/** `POST /auth/switch`: this browser's sign-in moves to another of the person's organizations. */
export const switchOrganization = (organization: string): Promise<Result<Done>> => request("SwitchOrg", { body: { organization } });

/** `POST /invitations/look`: what an invitation's link is for. */
export const lookInvitation = (token: string): Promise<Result<InvitationLook>> => request("LookInvitation", { body: { token } });

/** `POST /invitations/accept`. */
export const acceptInvitation = (draft: AcceptDraft): Promise<Result<Accepted>> => request("AcceptInvitation", { body: draft });

/** `POST /auth/reset`: a new password from a reset link. */
export const useResetLink = (draft: ResetDraft): Promise<Result<Done>> => request("UseReset", { body: draft });
