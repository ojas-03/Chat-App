using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using Microsoft.AspNetCore.SignalR;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.SignalR.Client;
using Orvyx.Common;
using Orvyx.Models.DTOs;
using static Orvyx.Tests.TestApi;

namespace Orvyx.Tests;

public sealed class DeliveryGateTests(OrvyxFactory factory)
{
    [Fact]
    public async Task Text_for_current_identity_is_stored()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        var fp = await bob.PublishBundleAsync();

        var response = await alice.SendTextAsync(bob.Id, V2(fp));

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
    }

    [Fact]
    public async Task Text_for_other_identity_is_409_recipient_keys_changed()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        await bob.PublishBundleAsync();

        var response = await alice.SendTextAsync(bob.Id, V2("AAAAAAAAAAAAAAAAAAAAAA"));

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        var problem = (await response.Content.ReadFromJsonAsync<ProblemDetails>(Ct))!;
        Assert.Equal("recipient-keys-changed", problem.Type);
        var history = (await bob.Client.GetFromJsonAsync<PagedResponse<MessageResponse>>($"/api/messages/{alice.Id}", Ct))!;
        Assert.Empty(history.Items);
    }

    [Fact]
    public async Task Text_to_user_without_bundle_is_409()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();

        var response = await alice.SendTextAsync(bob.Id, V2("AAAAAAAAAAAAAAAAAAAAAA"));

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        var problem = (await response.Content.ReadFromJsonAsync<ProblemDetails>(Ct))!;
        Assert.Equal("recipient-keys-changed", problem.Type);
    }

    [Fact]
    public async Task Non_v2_text_is_400()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        await bob.PublishBundleAsync();

        Assert.Equal(HttpStatusCode.BadRequest, (await alice.SendTextAsync(bob.Id, "hello")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest,
            (await alice.SendTextAsync(bob.Id, """{"v":1,"c":"AAAA"}""")).StatusCode);
    }

    [Fact]
    public async Task Hub_send_reports_the_same_code()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        await bob.PublishBundleAsync();
        await using var hub = await factory.ConnectHubAsync(alice);

        var error = await Assert.ThrowsAsync<HubException>(() =>
            hub.InvokeAsync<MessageResponse>("SendMessage", bob.Id, V2("AAAAAAAAAAAAAAAAAAAAAA"), null, Ct));

        Assert.Contains("recipient-keys-changed:", error.Message);
    }

    [Fact]
    public void Fingerprint_matches_known_vector()
    {
        var zeros = new byte[32];
        var expected = Base64Url(SHA256.HashData(zeros)[..16]);

        Assert.Equal(expected, IdentityFingerprint.Of(Base64Url(zeros)));
        Assert.Equal(22, expected.Length);
    }
}
