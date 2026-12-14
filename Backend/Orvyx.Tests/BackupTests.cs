using System.Net;
using System.Net.Http.Json;
using Orvyx.Models.DTOs;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using static Orvyx.Tests.TestApi;

namespace Orvyx.Tests;

public sealed class BackupTests(OrvyxFactory factory)
{
    private const string Route = "/api/backup";
    private const string Records = "/api/backup/records";

    private static string B64(int length, byte fill = 7) => WebEncoders.Base64UrlEncode(Enumerable.Repeat(fill, length).ToArray());

    private static Task<HttpResponseMessage> Put(TestUser user, string? keyCheck = null) =>
        user.Client.PutAsJsonAsync(Route, new { keyCheck = keyCheck ?? B64(16) }, Ct);

    private static Task<HttpResponseMessage> Upload(TestUser user, params string[] records) =>
        user.Client.PostAsJsonAsync(Records, new { records }, Ct);

    private static Task<BackupRecordsPage> Page(TestUser user, string query = "") =>
        user.Client.GetFromJsonAsync<BackupRecordsPage>($"{Records}{query}", Ct)!;

    [Fact]
    public async Task No_backup_is_404()
    {
        var user = await factory.RegisterAsync();
        Assert.Equal(HttpStatusCode.NotFound, (await user.Client.GetAsync(Route, Ct)).StatusCode);
    }

    [Fact]
    public async Task Put_then_get_returns_key_check()
    {
        var user = await factory.RegisterAsync();
        var keyCheck = B64(16, 3);
        Assert.Equal(HttpStatusCode.NoContent, (await Put(user, keyCheck)).StatusCode);

        var backup = await user.Client.GetFromJsonAsync<BackupResponse>(Route, Ct);
        Assert.Equal(keyCheck, backup!.KeyCheck);
        Assert.Equal(0, backup.RecordCount);

        Assert.Equal(HttpStatusCode.BadRequest, (await Put(user, B64(15))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await Put(user, "not base64!")).StatusCode);
    }

    [Fact]
    public async Task Records_page_in_order()
    {
        var user = await factory.RegisterAsync();
        await Put(user);
        var sent = Enumerable.Range(0, 5).Select(i => B64(28 + i, (byte)i)).ToArray();
        Assert.Equal(HttpStatusCode.NoContent, (await Upload(user, sent[..3])).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await Upload(user, sent[3..])).StatusCode);

        Assert.Equal(5, (await user.Client.GetFromJsonAsync<BackupResponse>(Route, Ct))!.RecordCount);

        var first = await Page(user, "?limit=2");
        Assert.Equal(sent[..2], first.Items.Select(i => i.Ciphertext));
        Assert.Equal(first.Items[^1].Id, first.NextAfter);

        var second = await Page(user, $"?after={first.NextAfter}&limit=2");
        Assert.Equal(sent[2..4], second.Items.Select(i => i.Ciphertext));

        var last = await Page(user, $"?after={second.NextAfter}&limit=2");
        Assert.Equal(sent[4..], last.Items.Select(i => i.Ciphertext));
        Assert.Null(last.NextAfter);

        var all = await Page(user);
        Assert.Equal(sent, all.Items.Select(i => i.Ciphertext));
        Assert.Null(all.NextAfter);
        Assert.Equal(all.Items.Select(i => i.Id).Order(), all.Items.Select(i => i.Id));

        Assert.Equal(HttpStatusCode.BadRequest, (await user.Client.GetAsync($"{Records}?limit=501", Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await user.Client.GetAsync($"{Records}?limit=0", Ct)).StatusCode);
    }

    [Fact]
    public async Task Put_again_replaces_key_check_and_deletes_records()
    {
        var user = await factory.RegisterAsync();
        await Put(user, B64(16, 1));
        await Upload(user, B64(40), B64(41));

        var newKeyCheck = B64(16, 2);
        Assert.Equal(HttpStatusCode.NoContent, (await Put(user, newKeyCheck)).StatusCode);

        var backup = await user.Client.GetFromJsonAsync<BackupResponse>(Route, Ct);
        Assert.Equal(newKeyCheck, backup!.KeyCheck);
        Assert.Equal(0, backup.RecordCount);
        Assert.Empty((await Page(user)).Items);
    }

    [Fact]
    public async Task Upload_without_backup_is_404()
    {
        var user = await factory.RegisterAsync();
        Assert.Equal(HttpStatusCode.NotFound, (await Upload(user, B64(40))).StatusCode);
    }

    [Fact]
    public async Task Oversized_record_and_batch_are_400()
    {
        var user = await factory.RegisterAsync();
        await Put(user);

        Assert.Equal(HttpStatusCode.NoContent, (await Upload(user, B64(28), B64(16 * 1024))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await Upload(user, B64(27))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await Upload(user, B64(16 * 1024 + 1))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await Upload(user, "not base64!")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await Upload(user)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await user.Client.PostAsJsonAsync(Records, new { records = new string?[] { null } }, Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await Upload(user, "")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await user.Client.PutAsJsonAsync(Route, new { keyCheck = (string?)null }, Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await Upload(user, Enumerable.Repeat(B64(40), 101).ToArray())).StatusCode);

        // A full batch of maximum-size records fits in the request body.
        Assert.Equal(HttpStatusCode.NoContent,
            (await Upload(user, Enumerable.Repeat(B64(16 * 1024), 100).ToArray())).StatusCode);
        // A rejected batch stores nothing.
        Assert.Equal(102, (await user.Client.GetFromJsonAsync<BackupResponse>(Route, Ct))!.RecordCount);
    }

    [Fact]
    public async Task Users_only_see_their_own_records()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        await Put(alice);
        await Put(bob, B64(16, 9));
        await Upload(alice, B64(40, 1));
        await Upload(bob, B64(41, 2), B64(42, 2));

        Assert.Equal([B64(40, 1)], (await Page(alice)).Items.Select(i => i.Ciphertext));
        Assert.Equal(2, (await Page(bob)).Items.Count);
        Assert.Equal(1, (await alice.Client.GetFromJsonAsync<BackupResponse>(Route, Ct))!.RecordCount);

        await bob.Client.DeleteAsync(Route, Ct);
        Assert.Equal(1, (await alice.Client.GetFromJsonAsync<BackupResponse>(Route, Ct))!.RecordCount);
    }

    [Fact]
    public async Task Delete_removes_everything()
    {
        var user = await factory.RegisterAsync();
        await Put(user);
        await Upload(user, B64(40));

        Assert.Equal(HttpStatusCode.NoContent, (await user.Client.DeleteAsync(Route, Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await user.Client.GetAsync(Route, Ct)).StatusCode);
        Assert.Empty((await Page(user)).Items);
        // Deleting again is fine.
        Assert.Equal(HttpStatusCode.NoContent, (await user.Client.DeleteAsync(Route, Ct)).StatusCode);
    }

    [Fact]
    public async Task Backup_requests_are_not_counted_against_the_global_rate_limit()
    {
        var user = await factory.RegisterAsync();
        using var limited = factory.WithWebHostBuilder(b => b.ConfigureAppConfiguration(c => c.AddInMemoryCollection(new Dictionary<string, string?> { ["RateLimiting:GlobalPermitLimit"] = "3" })));
        using var client = limited.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", user.AccessToken);

        for (var i = 0; i < 10; i++)
            Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(Route, Ct)).StatusCode);

        for (var i = 0; i < 3; i++)
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/conversations", Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await client.GetAsync("/api/conversations", Ct)).StatusCode);
    }
}
