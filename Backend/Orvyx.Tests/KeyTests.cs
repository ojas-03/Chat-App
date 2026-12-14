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
    public async Task Retire_with_matching_fingerprint_deletes_bundle()
    {
        var owner = await factory.RegisterAsync();
        var other = await factory.RegisterAsync();
        var fp = await owner.PublishBundleAsync();

        var response = await owner.Client.DeleteAsync($"/api/keys/bundle?fingerprint={Uri.EscapeDataString(fp)}", Ct);

        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        var fetch = await other.Client.GetAsync($"/api/keys/bundle/{owner.Id}", Ct);
        Assert.Equal(HttpStatusCode.NotFound, fetch.StatusCode);
    }

    [Fact]
    public async Task Retire_with_other_fingerprint_keeps_bundle()
    {
        var owner = await factory.RegisterAsync();
        var other = await factory.RegisterAsync();
        await owner.PublishBundleAsync();

        var response = await owner.Client.DeleteAsync("/api/keys/bundle?fingerprint=not-my-fingerprint", Ct);

        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        var fetch = await other.Client.GetAsync($"/api/keys/bundle/{owner.Id}", Ct);
        Assert.Equal(HttpStatusCode.OK, fetch.StatusCode);
    }

    [Fact]
    public async Task Retire_without_fingerprint_is_rejected()
    {
        var owner = await factory.RegisterAsync();
        var response = await owner.Client.DeleteAsync("/api/keys/bundle", Ct);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Send_after_retire_is_rejected()
    {
        var owner = await factory.RegisterAsync();
        var sender = await factory.RegisterAsync();
        var fp = await owner.PublishBundleAsync();
        Assert.Equal(HttpStatusCode.Created, (await sender.SendTextAsync(owner.Id, V2(fp))).StatusCode);

        await owner.Client.DeleteAsync($"/api/keys/bundle?fingerprint={Uri.EscapeDataString(fp)}", Ct);

        var response = await sender.SendTextAsync(owner.Id, V2(fp));
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
    }

    [Fact]
    public async Task New_bundle_after_retire_pushes_BundlePublished()
    {
        var owner = await factory.RegisterAsync();
        var partner = await factory.RegisterAsync();
        var fp = await owner.PublishBundleAsync();
        await partner.SendTextAsync(owner.Id, V2(fp));
        await owner.Client.DeleteAsync($"/api/keys/bundle?fingerprint={Uri.EscapeDataString(fp)}", Ct);

        await using var partnerHub = await factory.ConnectHubAsync(partner);
        var published = new TaskCompletionSource<Guid>();
        partnerHub.On<Guid>("BundlePublished", id => published.TrySetResult(id));

        await owner.PublishBundleAsync();

        Assert.Equal(owner.Id, await published.Task.WithTimeout());
    }

    [Fact]
    public async Task Bundle_upload_with_same_identity_does_not_push_BundlePublished()
    {
        var owner = await factory.RegisterAsync();
        var partner = await factory.RegisterAsync();
        var fp = await owner.PublishBundleAsync();
        await partner.SendTextAsync(owner.Id, V2(fp));

        await using var partnerHub = await factory.ConnectHubAsync(partner);
        var publishedCount = 0;
        partnerHub.On<Guid>("BundlePublished", _ => Interlocked.Increment(ref publishedCount));
        var changed = new TaskCompletionSource<int>();
        partnerHub.On<Guid>("IdentityKeyChanged", _ => changed.TrySetResult(Volatile.Read(ref publishedCount)));

        // Same identity, new signed prekey and replenished one-time prekeys.
        var current = (await partner.Client.GetFromJsonAsync<PrekeyBundleResponse>($"/api/keys/bundle/{owner.Id}", Ct))!;
        var same = await owner.Client.PostAsJsonAsync("/api/keys/bundle", new UploadPrekeyBundleRequest(
            current.IdentityPublicKey, "signed-prekey-2", "signature", 2,
            [new OneTimePrekeyDto(5, "otp-5")]), Ct);
        Assert.Equal(HttpStatusCode.NoContent, same.StatusCode);

        // A real identity change pushes IdentityKeyChanged before BundlePublished on the same
        // connection, so the count seen at that moment covers only the same-identity upload.
        await owner.PublishBundleAsync();
        Assert.Equal(0, await changed.Task.WithTimeout());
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
