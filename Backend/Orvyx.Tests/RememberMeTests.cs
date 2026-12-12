using System.Net;
using System.Net.Http.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Orvyx.Controllers;
using Orvyx.Data;
using static Orvyx.Tests.TestApi;

namespace Orvyx.Tests;

/// <summary>"Keep me signed in": persistent cookies when remembered, browser-session cookies otherwise.</summary>
public sealed class RememberMeTests(OrvyxFactory factory)
{
    private static readonly TimeSpan SessionLifetime = TimeSpan.FromHours(12);

    [Fact]
    public async Task Login_with_remember_me_sets_expiring_cookies()
    {
        var response = await LoginAsync(new { email = (await factory.RegisterAsync()).Email, password = Password, rememberMe = true });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        AssertCookies(response, expiring: true);
    }

    [Fact]
    public async Task Login_without_remember_me_sets_session_cookies()
    {
        var user = await factory.RegisterAsync();
        var before = DateTime.UtcNow;

        var response = await LoginAsync(new { email = user.Email, password = Password, rememberMe = false });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        AssertCookies(response, expiring: false);
        await AssertLatestTokenIsSessionAsync(user.Id, before);
    }

    [Fact]
    public async Task Login_without_remember_me_flag_is_remembered()
    {
        var response = await LoginAsync(new { email = (await factory.RegisterAsync()).Email, password = Password });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        AssertCookies(response, expiring: true);
    }

    [Fact]
    public async Task Register_without_remember_me_sets_session_cookies()
    {
        var response = await factory.CreateBrowserClient().PostAsJsonAsync("/api/auth/register",
            new { email = NewEmail(), fullName = "Ada", password = Password, rememberMe = false }, Ct);

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        AssertCookies(response, expiring: false);
    }

    [Fact]
    public async Task Refresh_keeps_the_session_cookie_choice()
    {
        var user = await factory.RegisterAsync();
        var client = factory.CreateBrowserClient();
        var login = await client.PostAsJsonAsync("/api/auth/login",
            new { email = user.Email, password = Password, rememberMe = false }, Ct);
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);

        var beforeRefresh = DateTime.UtcNow;
        var refresh = await client.PostAsync("/api/auth/refresh", null, Ct);

        Assert.Equal(HttpStatusCode.OK, refresh.StatusCode);
        AssertCookies(refresh, expiring: false);
        await AssertLatestTokenIsSessionAsync(user.Id, beforeRefresh);
    }

    private Task<HttpResponseMessage> LoginAsync(object body) =>
        factory.CreateBrowserClient().PostAsJsonAsync("/api/auth/login", body, Ct);

    private static void AssertCookies(HttpResponseMessage response, bool expiring)
    {
        var cookies = response.Headers.GetValues("Set-Cookie").ToList();
        foreach (var name in new[] { AuthCookies.AccessToken, AuthCookies.RefreshToken })
        {
            var cookie = Assert.Single(cookies, c => c.StartsWith(name + "=", StringComparison.Ordinal));
            Assert.Equal(expiring, cookie.Contains("expires=", StringComparison.OrdinalIgnoreCase));
        }
    }

    /// <summary>The stored token, not just the cookie: Persistent is false and the lifetime is 12 hours.</summary>
    private async Task AssertLatestTokenIsSessionAsync(Guid userId, DateTime issuedAfter)
    {
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var token = await db.RefreshTokens.AsNoTracking().Where(t => t.UserId == userId)
            .OrderByDescending(t => t.CreatedAt).FirstAsync(Ct);
        Assert.False(token.Persistent);
        Assert.InRange(token.ExpiresAt, issuedAfter + SessionLifetime - TimeSpan.FromMinutes(1),
            DateTime.UtcNow + SessionLifetime + TimeSpan.FromMinutes(1));
    }
}
