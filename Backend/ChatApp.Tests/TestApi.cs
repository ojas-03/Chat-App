using System.Net.Http.Headers;
using System.Net.Http.Json;
using ChatApp.Models.DTOs;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.SignalR.Client;

namespace ChatApp.Tests;

public sealed record TestUser(
    Guid Id, string Email, string Password, string FullName, string AccessToken, string RefreshToken, HttpClient Client);

public static class TestApi
{
    public const string Password = "correct horse battery staple";
    public static CancellationToken Ct => TestContext.Current.CancellationToken;

    /// <summary>Client with a cookie jar, as a browser would behave (https so Secure cookies are kept).</summary>
    public static HttpClient CreateBrowserClient(this ChatAppFactory factory) =>
        factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            BaseAddress = new Uri("https://localhost"),
            HandleCookies = true,
        });

    /// <summary>Client without cookies that authenticates with an Authorization header, as a native app would.</summary>
    public static HttpClient CreateBearerClient(this ChatAppFactory factory, string? accessToken)
    {
        var client = factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            BaseAddress = new Uri("https://localhost"),
            HandleCookies = false,
        });
        if (accessToken is not null)
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        return client;
    }

    public static string NewEmail() => $"user-{Guid.NewGuid():N}@example.com";

    public static async Task<TestUser> RegisterAsync(this ChatAppFactory factory, string fullName = "Test User")
    {
        var email = NewEmail();
        var client = factory.CreateBrowserClient();
        var response = await client.PostAsJsonAsync("/api/auth/register",
            new { email, fullName, password = Password }, Ct);
        response.EnsureSuccessStatusCode();

        var auth = (await response.Content.ReadFromJsonAsync<AuthResponse>(Ct))!;
        return new TestUser(auth.User.Id, email, Password, fullName, auth.AccessToken,
            GetCookie(response, ChatApp.Controllers.AuthCookies.RefreshToken), client);
    }

    public static Task<HttpResponseMessage> SendTextAsync(this TestUser sender, Guid receiverId, string? text)
    {
        var form = new MultipartFormDataContent();
        if (text is not null)
            form.Add(new StringContent(text), "text");
        return sender.Client.PostAsync($"/api/messages/{receiverId}", form, Ct);
    }

    public static async Task<HubConnection> ConnectHubAsync(this ChatAppFactory factory, TestUser user)
    {
        var connection = new HubConnectionBuilder()
            .WithUrl(new Uri(factory.Server.BaseAddress, "hubs/chat"), options =>
            {
                options.HttpMessageHandlerFactory = _ => factory.Server.CreateHandler();
                options.Transports = HttpTransportType.LongPolling;
                options.AccessTokenProvider = () => Task.FromResult<string?>(user.AccessToken);
            })
            .Build();

        await connection.StartAsync(Ct);
        return connection;
    }

    public static async Task<T> WithTimeout<T>(this Task<T> task) => await task.WaitAsync(TimeSpan.FromSeconds(15), Ct);

    /// <summary>Value of a cookie set by the response.</summary>
    public static string GetCookie(HttpResponseMessage response, string name) =>
        response.Headers.GetValues("Set-Cookie")
            .Select(c => c.Split(';')[0])
            .Single(c => c.StartsWith(name + "=", StringComparison.Ordinal))[(name.Length + 1)..];
}
