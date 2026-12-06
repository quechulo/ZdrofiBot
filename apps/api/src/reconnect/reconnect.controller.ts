import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
import { loginPage, messagePage, PAGE_CSP, PAGE_CSS, PAGE_SCRIPT } from "./page.js";
import { ReconnectService, type TicketStatus } from "./reconnect.service.js";

/**
 * The phone's ticket. __Host- makes the browser insist on Secure, Path=/ and no
 * Domain; HttpOnly keeps it from scripts; Strict keeps other sites from sending it.
 */
export const TICKET_COOKIE = "__Host-rt";

function ticketFrom(cookieHeader: string | undefined): string | null {
  for (const part of (cookieHeader ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === TICKET_COOKIE) return value.join("=") || null;
  }
  return null;
}

/** All Nest needs from the response here, so the API doesn't depend on Express's types. */
interface HeaderSink {
  setHeader(name: string, value: string): void;
}

@Controller()
export class ReconnectController {
  constructor(private readonly reconnect: ReconnectService) {}

  /** Opening the page never uses the link up; only Start does. */
  @Get("r/:token")
  @Header("Content-Type", "text/html; charset=utf-8")
  @Header("Content-Security-Policy", PAGE_CSP)
  @Header("Cache-Control", "no-store")
  @Header("X-Robots-Tag", "noindex")
  async page(@Param("token") token: string, @Headers("cookie") cookie?: string): Promise<string> {
    const now = new Date();
    // The same phone coming back, such as after a reload, rejoins its login.
    const mine = await this.reconnect.status(ticketFrom(cookie), now);
    if (mine.status === "pending" || mine.status === "ready") return loginPage("resume");
    const state = await this.reconnect.inspectLink(token, now);
    return state === "valid" ? loginPage("start") : messagePage(state);
  }

  @Get("static/reconnect.js")
  @Header("Content-Type", "text/javascript; charset=utf-8")
  @Header("Cache-Control", "no-cache")
  script(): string {
    return PAGE_SCRIPT;
  }

  @Get("static/reconnect.css")
  @Header("Content-Type", "text/css; charset=utf-8")
  @Header("Cache-Control", "no-cache")
  styles(): string {
    return PAGE_CSS;
  }

  @Post("api/reconnect/start")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async start(@Body() body: unknown, @Res({ passthrough: true }) response: HeaderSink): Promise<{ status: string }> {
    const token = (body as { token?: unknown } | null)?.token;
    if (typeof token !== "string") throw new BadRequestException({ status: "bad-request" });
    const now = new Date();
    const result = await this.reconnect.start(token, now);
    if (result.status !== "started") return { status: result.status };
    const maxAge = Math.max(1, Math.round((result.expiresAt.getTime() - now.getTime()) / 1000));
    response.setHeader(
      "Set-Cookie",
      `${TICKET_COOKIE}=${result.ticket}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`,
    );
    return { status: "started" };
  }

  @Get("api/reconnect/status")
  @Header("Cache-Control", "no-store")
  status(@Headers("cookie") cookie?: string): Promise<TicketStatus> {
    return this.reconnect.status(ticketFrom(cookie), new Date());
  }

  /** Caddy's forward_auth, before every request to the screen. 204 lets it through. */
  @Get("api/reconnect/auth")
  @HttpCode(204)
  @Header("Cache-Control", "no-store")
  async auth(@Headers("cookie") cookie?: string): Promise<void> {
    if (!(await this.reconnect.authorize(ticketFrom(cookie), new Date()))) throw new UnauthorizedException();
  }
}
