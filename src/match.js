// Which saved logins belong to which page.
//
// The rule copies what password managers do for autofill, with no guessing:
//   - The page's host must equal a host saved on the login, or be a subdomain of it
//     ("login.example.com" fits a login saved for "example.com"; "example.com.evil.io" and
//     "evilexample.com" do not). A leading "www." is ignored on both sides.
//   - A login saved with an explicit port only fits that port.
//   - Pages must be https. Plain http is allowed only on this computer (localhost, 127.0.0.1, ::1,
//     *.localhost), which is where the tests run. A login saved for https never fits an http page.
//
// The extension carries its own copy of these checks (extension/lib/match.js) and runs them again
// right before it writes anything into a page.

export { parseSite, hostOf, isLoopbackHost, pageAllowed, siteMatches, matchingHosts } from "../extension/lib/match.js";
