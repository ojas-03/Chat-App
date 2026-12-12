using System.Net;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using static ChatApp.Tests.TestApi;

namespace ChatApp.Tests;

public sealed class StartupTests(ChatAppFactory factory)
{
    [Theory]
    [InlineData("")]
    [InlineData("too-short-secret")]
    public void Startup_fails_when_the_jwt_secret_is_missing_or_weak(string secret)
    {
        using var misconfigured = factory.WithWebHostBuilder(builder =>
            builder.ConfigureAppConfiguration(config => config.AddInMemoryCollection(
                new Dictionary<string, string?> { ["Jwt:SecretKey"] = secret })));

        var error = Record.Exception(() => misconfigured.CreateClient());

        Assert.NotNull(error);
        Assert.Contains("SecretKey", error.ToString());
    }

    [Fact]
    public async Task Cors_allows_configured_origins_only()
    {
        var client = factory.CreateBearerClient(null);

        var allowed = await client.SendAsync(Preflight("http://localhost:5173"), Ct);
        var denied = await client.SendAsync(Preflight("https://evil.example"), Ct);

        Assert.Equal("http://localhost:5173", allowed.Headers.GetValues("Access-Control-Allow-Origin").Single());
        Assert.Equal("true", allowed.Headers.GetValues("Access-Control-Allow-Credentials").Single());
        Assert.False(denied.Headers.Contains("Access-Control-Allow-Origin"));
    }

    [Fact]
    public async Task Health_endpoints_report_healthy()
    {
        var client = factory.CreateBearerClient(null);

        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health/live", Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health/ready", Ct)).StatusCode);
    }

    private static HttpRequestMessage Preflight(string origin)
    {
        var request = new HttpRequestMessage(HttpMethod.Options, "/api/auth/login");
        request.Headers.Add("Origin", origin);
        request.Headers.Add("Access-Control-Request-Method", "POST");
        request.Headers.Add("Access-Control-Request-Headers", "content-type");
        return request;
    }
}
