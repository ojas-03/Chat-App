using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using ChatApp.Models.DTOs;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.AspNetCore.SignalR;
using static ChatApp.Tests.TestApi;

namespace ChatApp.Tests;

public sealed class MessageTests(ChatAppFactory factory)
{
    [Fact]
    public async Task Sending_validates_recipient_and_content()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();

        Assert.Equal(HttpStatusCode.BadRequest, (await alice.SendTextAsync(alice.Id, "hi me")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await alice.SendTextAsync(Guid.NewGuid(), "hi?")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await alice.SendTextAsync(bob.Id, null)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await alice.SendTextAsync(bob.Id, "   ")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await alice.SendTextAsync(bob.Id, new string('x', 10_001))).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await alice.SendTextAsync(bob.Id, "hello")).StatusCode);
    }

    [Fact]
    public async Task Image_uploads_reject_non_images_and_report_unconfigured_storage()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();

        var text = await alice.Client.PostAsync($"/api/messages/{bob.Id}", ImageForm("text/plain"), Ct);
        Assert.Equal(HttpStatusCode.BadRequest, text.StatusCode);

        // No Cloudinary credentials in the test environment: a clear 503 rather than a crash.
        var png = await alice.Client.PostAsync($"/api/messages/{bob.Id}", ImageForm("image/png"), Ct);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, png.StatusCode);
    }

    [Fact]
    public async Task Conversation_history_is_paged_newest_first()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        var sent = new List<Guid>();
        for (var i = 0; i < 5; i++)
        {
            var sender = i % 2 == 0 ? alice : bob;
            var response = await sender.SendTextAsync(sender == alice ? bob.Id : alice.Id, $"message {i}");
            sent.Add((await response.Content.ReadFromJsonAsync<MessageResponse>(Ct))!.Id);
        }

        var seen = new List<MessageResponse>();
        string? cursor = null;
        var pages = 0;
        do
        {
            var url = $"/api/messages/{bob.Id}?limit=2" + (cursor is null ? "" : $"&cursor={cursor}");
            var page = (await alice.Client.GetFromJsonAsync<PagedResponse<MessageResponse>>(url, Ct))!;
            seen.AddRange(page.Items);
            cursor = page.NextCursor;
            pages++;
        } while (cursor is not null);

        Assert.Equal(3, pages);
        Assert.Equal(Enumerable.Reverse(sent), seen.Select(m => m.Id));
        Assert.Equal(seen.OrderByDescending(m => m.CreatedAt).Select(m => m.Id), seen.Select(m => m.Id));
    }

    [Fact]
    public async Task Invalid_cursor_is_a_bad_request()
    {
        var alice = await factory.RegisterAsync();
        var response = await alice.Client.GetAsync($"/api/messages/{Guid.NewGuid()}?cursor=not-a-cursor!", Ct);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Conversations_list_only_chat_partners_most_recent_first_without_emails()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync("Bob");
        var carol = await factory.RegisterAsync("Carol");
        var stranger = await factory.RegisterAsync();

        await alice.SendTextAsync(bob.Id, "hi bob");
        await carol.SendTextAsync(alice.Id, "hi alice");

        var response = await alice.Client.GetAsync("/api/conversations", Ct);
        var json = await response.Content.ReadAsStringAsync(Ct);
        var page = (await response.Content.ReadFromJsonAsync<PagedResponse<ConversationResponse>>(Ct))!;

        Assert.Equal([carol.Id, bob.Id], page.Items.Select(c => c.User.Id));
        Assert.DoesNotContain("@example.com", json);

        var strangers = (await stranger.Client.GetFromJsonAsync<PagedResponse<ConversationResponse>>("/api/conversations", Ct))!;
        Assert.Empty(strangers.Items);
    }

    [Fact]
    public async Task Messages_are_delivered_in_real_time_from_rest_and_from_the_hub()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        await using var bobHub = await factory.ConnectHubAsync(bob);
        await using var aliceHub = await factory.ConnectHubAsync(alice);

        var received = new List<MessageResponse>();
        var twoMessages = new TaskCompletionSource();
        bobHub.On<MessageResponse>("ReceiveMessage", m =>
        {
            lock (received)
            {
                received.Add(m);
                if (received.Count == 2)
                    twoMessages.TrySetResult();
            }
        });

        await alice.SendTextAsync(bob.Id, "via rest");
        var viaHub = await aliceHub.InvokeAsync<MessageResponse>("SendMessage", bob.Id, "via hub", Ct);

        await twoMessages.Task.WaitAsync(TimeSpan.FromSeconds(15), Ct);
        Assert.Equal(["via rest", "via hub"], received.Select(m => m.Text));
        Assert.Equal(viaHub.Id, received[1].Id);
    }

    [Fact]
    public async Task Hub_errors_are_reported_without_internal_details()
    {
        var alice = await factory.RegisterAsync();
        await using var hub = await factory.ConnectHubAsync(alice);

        var error = await Assert.ThrowsAsync<HubException>(() =>
            hub.InvokeAsync<MessageResponse>("SendMessage", Guid.NewGuid(), "hello?", Ct));

        Assert.Contains("Recipient not found.", error.Message);
    }

    [Fact]
    public async Task Presence_is_shared_only_with_chat_partners()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        var stranger = await factory.RegisterAsync();
        await alice.SendTextAsync(bob.Id, "hi");

        await using var bobHub = await factory.ConnectHubAsync(bob);
        await using var strangerHub = await factory.ConnectHubAsync(stranger);
        var bobSawOnline = new TaskCompletionSource<Guid>();
        var strangerSawOnline = new TaskCompletionSource<Guid>();
        bobHub.On<Guid>("UserOnline", id => bobSawOnline.TrySetResult(id));
        strangerHub.On<Guid>("UserOnline", id => strangerSawOnline.TrySetResult(id));

        await using var aliceHub = await factory.ConnectHubAsync(alice);

        Assert.Equal(alice.Id, await bobSawOnline.Task.WithTimeout());
        var online = await bobHub.InvokeAsync<List<Guid>>("GetOnlineUsers", new[] { alice.Id, Guid.NewGuid() }, Ct);
        Assert.Equal([alice.Id], online);

        // A stranger can neither receive nor query Alice's presence.
        var strangerQuery = await strangerHub.InvokeAsync<List<Guid>>("GetOnlineUsers", new[] { alice.Id }, Ct);
        Assert.Empty(strangerQuery);
        await Task.Delay(500, Ct);
        Assert.False(strangerSawOnline.Task.IsCompleted);
    }

    private static MultipartFormDataContent ImageForm(string contentType)
    {
        var file = new ByteArrayContent([0x89, 0x50, 0x4E, 0x47, 1, 2, 3, 4]);
        file.Headers.ContentType = new MediaTypeHeaderValue(contentType);
        return new MultipartFormDataContent { { file, "image", "picture.png" } };
    }
}
