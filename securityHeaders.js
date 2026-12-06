// `X-Content-Type-Options: nosniff` on every plain HTTP answer (hardening, MIP-2691).
//
// A Hocuspocus extension, not a line in the `onRequest` of server.js: extensions run before the
// server's own hook, so the header is already on the response whatever answers it (a JSON handler,
// a hook that rejects, or Hocuspocus's default "OK"). `setHeader` headers are merged by the later
// `writeHead`.
export const nosniffExtension = {
    priority: 1000,
    async onRequest({ response }) {
        response.setHeader("X-Content-Type-Options", "nosniff");
    },
};
