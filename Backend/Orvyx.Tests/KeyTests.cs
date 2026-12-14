using System.Net;
using System.Net.Http.Json;
using Orvyx.Models.DTOs;
using Microsoft.AspNetCore.SignalR.Client;
using static Orvyx.Tests.TestApi;

namespace Orvyx.Tests;

public sealed class KeyTests(OrvyxFactory factory)
{
    [Fact]
    public async Task Concurrent_fetches_never_hand_out_the_same_one_time_prekey()
    {
        var owner = await factory.RegisterAsync();
        await Upload(owner, "identity-1", Enumerable.Range(1, 20));
        var requester = await factory.RegisterAsync();

        var bundles = await Task.WhenAll(Enumerable.Range(0, 25).Select(async _ =>
            (await requester.Client.GetFromJsonAsync<PrekeyBundleResponse>($"/api/keys/bundle/{owner.Id}", Ct))!));

        var handedOut = bundles.Where(b => b.OneTimePrekey is not null).Select(b => b.OneTimePrekey!.KeyId).ToList();
        Assert.Equal(20, handedOut.Count);
        Assert.Equal(20, handedOut.Distinct().Count());
        Assert.All(bundles, b => Assert.Equal("identity-1", b.IdentityPublicKey));

        var count = await owner.Client.GetFromJsonAsync<PrekeyCountResponse>("/api/keys/prekey-count", Ct);
        Assert.Equal(0, count!.RemainingCount);
    }

    [Fact]
    public async Task Duplicate_prekey_ids_are_rejected()
    {
        var owner = await factory.RegisterAsync();

        var inRequest = await Upload(owner, "identity", [1, 1]);
        Assert.Equal(HttpStatusCode.BadRequest, inRequest.StatusCode);

        Assert.Equal(HttpStatusCode.NoContent, (await Upload(owner, "identity", [1, 2])).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await Upload(owner, "identity", [2, 3])).StatusCode);
    }

    [Fact]
    public async Task Too_many_prekeys_in_one_upload_are_rejected()
    {
        var owner = await factory.RegisterAsync();
        var response = await Upload(owner, "identity", Enumerable.Range(1, 101));
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task New_identity_key_discards_old_prekeys_and_notifies_chat_partners()
    {
        var owner = await factory.RegisterAsync();
        var partner = await factory.RegisterAsync();
        var ownerFp = await owner.PublishBundleAsync();
        await partner.SendTextAsync(owner.Id, V2(ownerFp));
        await Upload(owner, "identity-old", [1, 2, 3]);

        await using var partnerHub = await factory.ConnectHubAsync(partner);
        var changed = new TaskCompletionSource<Guid>();
        partnerHub.On<Guid>("IdentityKeyChanged", id => changed.TrySetResult(id));

        // A reinstalled client starts numbering prekeys from 1 again.
        Assert.Equal(HttpStatusCode.NoContent, (await Upload(owner, "identity-new", [1, 2])).StatusCode);

        Assert.Equal(owner.Id, await changed.Task.WithTimeout());
        var count = await owner.Client.GetFromJsonAsync<PrekeyCountResponse>("/api/keys/prekey-count", Ct);
        Assert.Equal(2, count!.RemainingCount);
    }

    [Fact]
    public async Task Fetching_a_missing_bundle_is_not_found()
    {
        var requester = await factory.RegisterAsync();
        var response = await requester.Client.GetAsync($"/api/keys/bundle/{Guid.NewGuid()}", Ct);
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    private static Task<HttpResponseMessage> Upload(TestUser owner, string identityKey, IEnumerable<int> keyIds) =>
        owner.Client.PostAsJsonAsync("/api/keys/bundle", new UploadPrekeyBundleRequest(
            identityKey, "signed-prekey", "signature", 1,
            keyIds.Select(id => new OneTimePrekeyDto(id, $"otp-{id}")).ToList()), Ct);
}
