using System.Net;
using System.Net.Http.Json;
using System.Text;
using ChatApp.Controllers;
using ChatApp.Models.DTOs;
using Microsoft.AspNetCore.Mvc;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;
using static ChatApp.Tests.TestApi;

namespace ChatApp.Tests;

public sealed class AuthTests(ChatAppFactory factory)
{
    [Fact]
    public async Task Register_sets_secure_httponly_cookies_and_scopes_refresh_cookie_to_auth_endpoints()
    {
        var client = factory.CreateBrowserClient();
        var response = await client.PostAsJsonAsync("/api/auth/register",
            new { email = NewEmail(), fullName = "Ada", password = Password }, Ct);

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var cookies = response.Headers.GetValues("Set-Cookie").ToList();

        var access = Assert.Single(cookies, c => c.StartsWith(AuthCookies.AccessToken + "="));
        Assert.Contains("httponly", access, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("secure", access, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", access, StringComparison.OrdinalIgnoreCase);

        var refresh = Assert.Single(cookies, c => c.StartsWith(AuthCookies.RefreshToken + "="));
        Assert.Contains("path=/api/auth", refresh, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("httponly", refresh, StringComparison.OrdinalIgnoreCase);

        var body = await response.Content.ReadFromJsonAsync<AuthResponse>(Ct);
        Assert.False(string.IsNullOrEmpty(body!.AccessToken));
    }

    [Theory]
    [InlineData("not-an-email", "Ada", Password)]
    [InlineData("ok@example.com", "Ada", "short")]
    [InlineData("ok@example.com", "", Password)]
    [InlineData("ok@example.com", "   ", Password)]
    public async Task Register_rejects_invalid_input(string email, string fullName, string password)
    {
        var response = await factory.CreateBrowserClient()
            .PostAsJsonAsync("/api/auth/register", new { email, fullName, password }, Ct);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Register_rejects_password_longer_than_bcrypt_limit()
    {
        var password = new string('é', 40); // 40 chars but 80 UTF-8 bytes
        var response = await factory.CreateBrowserClient()
            .PostAsJsonAsync("/api/auth/register", new { email = NewEmail(), fullName = "Ada", password }, Ct);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Register_treats_email_case_insensitively()
    {
        var user = await factory.RegisterAsync();

        var response = await factory.CreateBrowserClient().PostAsJsonAsync("/api/auth/register",
            new { email = user.Email.ToUpperInvariant(), fullName = "Copy", password = Password }, Ct);

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);

        var login = await factory.CreateBrowserClient().PostAsJsonAsync("/api/auth/login",
            new { email = "  " + user.Email.ToUpperInvariant(), password = Password }, Ct);
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);
    }

    [Fact]
    public async Task Login_failures_return_the_same_problem_for_wrong_password_and_unknown_email()
    {
        var user = await factory.RegisterAsync();
        var client = factory.CreateBrowserClient();

        var wrongPassword = await client.PostAsJsonAsync("/api/auth/login",
            new { email = user.Email, password = "wrong password!" }, Ct);
        var unknownEmail = await client.PostAsJsonAsync("/api/auth/login",
            new { email = NewEmail(), password = Password }, Ct);

        Assert.Equal(HttpStatusCode.Unauthorized, wrongPassword.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, unknownEmail.StatusCode);
        var a = await wrongPassword.Content.ReadFromJsonAsync<ProblemDetails>(Ct);
        var b = await unknownEmail.Content.ReadFromJsonAsync<ProblemDetails>(Ct);
        Assert.Equal(a!.Detail, b!.Detail);
        Assert.Equal("application/problem+json", wrongPassword.Content.Headers.ContentType?.MediaType);
    }

    [Fact]
    public async Task Protected_endpoint_requires_a_token()
    {
        var response = await factory.CreateBearerClient(null).GetAsync("/api/users/me", Ct);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Token_signed_with_another_key_is_rejected()
    {
        var forged = new JsonWebTokenHandler().CreateToken(new SecurityTokenDescriptor
        {
            Issuer = "chatapp-api",
            Audience = "chatapp-clients",
            Expires = DateTime.UtcNow.AddMinutes(5),
            Claims = new Dictionary<string, object> { [JwtRegisteredClaimNames.Sub] = Guid.NewGuid().ToString() },
            SigningCredentials = new SigningCredentials(
                new SymmetricSecurityKey(Encoding.UTF8.GetBytes("DefaultDevelopmentSuperSecretKeyForChatApp1234567890!")),
                SecurityAlgorithms.HmacSha256),
        });

        var response = await factory.CreateBearerClient(forged).GetAsync("/api/users/me", Ct);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Authorization_header_takes_precedence_over_cookie()
    {
        var cookieUser = await factory.RegisterAsync("Cookie User");
        var headerUser = await factory.RegisterAsync("Header User");

        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/users/me");
        request.Headers.Authorization = new("Bearer", headerUser.AccessToken);
        var response = await cookieUser.Client.SendAsync(request, Ct);

        var me = await response.Content.ReadFromJsonAsync<UserProfileResponse>(Ct);
        Assert.Equal(headerUser.Id, me!.Id);
    }

    [Fact]
    public async Task Refresh_rotates_tokens_and_reusing_an_old_token_revokes_the_session()
    {
        var user = await factory.RegisterAsync();
        var original = user.RefreshToken;

        var first = await user.Client.PostAsync("/api/auth/refresh", null, Ct);
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        var rotated = GetCookie(first, AuthCookies.RefreshToken);
        Assert.NotEqual(original, rotated);

        // The new access token works.
        var auth = await first.Content.ReadFromJsonAsync<AuthResponse>(Ct);
        var me = await factory.CreateBearerClient(auth!.AccessToken).GetAsync("/api/users/me", Ct);
        Assert.Equal(HttpStatusCode.OK, me.StatusCode);

        // Replaying the rotated-out token (as a thief would) fails...
        Assert.Equal(HttpStatusCode.Unauthorized, await RefreshWith(original));

        // ...and also kills the legitimate, newer token in the same family.
        Assert.Equal(HttpStatusCode.Unauthorized, await RefreshWith(rotated));
    }

    [Fact]
    public async Task Concurrent_refreshes_with_the_same_token_let_at_most_one_succeed()
    {
        var user = await factory.RegisterAsync();
        var token = user.RefreshToken;

        var results = await Task.WhenAll(Enumerable.Range(0, 5).Select(_ => RefreshWith(token)));

        Assert.True(results.Count(s => s == HttpStatusCode.OK) <= 1);
    }

    [Fact]
    public async Task Logout_revokes_the_refresh_token_and_clears_cookies()
    {
        var user = await factory.RegisterAsync();
        var token = user.RefreshToken;

        var logout = await user.Client.PostAsync("/api/auth/logout", null, Ct);

        Assert.Equal(HttpStatusCode.NoContent, logout.StatusCode);
        Assert.Contains(logout.Headers.GetValues("Set-Cookie"), c => c.StartsWith(AuthCookies.RefreshToken + "=;"));
        Assert.Equal(HttpStatusCode.Unauthorized, await RefreshWith(token));
    }

    [Fact]
    public async Task Refresh_without_a_cookie_is_unauthorized()
    {
        var response = await factory.CreateBearerClient(null).PostAsync("/api/auth/refresh", null, Ct);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    private async Task<HttpStatusCode> RefreshWith(string refreshToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/auth/refresh");
        request.Headers.Add("Cookie", $"{AuthCookies.RefreshToken}={refreshToken}");
        var response = await factory.CreateBearerClient(null).SendAsync(request, Ct);
        return response.StatusCode;
    }
}
