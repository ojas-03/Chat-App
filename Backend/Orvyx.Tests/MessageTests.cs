using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using Orvyx.Models.DTOs;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.AspNetCore.SignalR;
using static Orvyx.Tests.TestApi;

namespace Orvyx.Tests;

public sealed class MessageTests(OrvyxFactory factory)
{
    [Fact]
    public async Task Sending_validates_recipient_and_content()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        var fp = await bob.PublishBundleAsync();
        Assert.Equal(HttpStatusCode.BadRequest, (await alice.SendTextAsync(alice.Id, V2(fp))).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await alice.SendTextAsync(Guid.NewGuid(), V2(fp))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await alice.SendTextAsync(bob.Id, null)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await alice.SendTextAsync(bob.Id, "   ")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await alice.SendTextAsync(bob.Id, new string('x', 10_001))).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await alice.SendTextAsync(bob.Id, V2(fp))).StatusCode);
    }

    [Fact]
    public async Task Image_upload_endpoint_rejects_non_images_and_reports_unconfigured_storage()
    {
        var alice = await factory.RegisterAsync();

        var text = await alice.Client.PostAsync("/api/messages/images", ImageForm("text/plain"), Ct);
        Assert.Equal(HttpStatusCode.BadRequest, text.StatusCode);

        // No Cloudinary credentials in the test environment: a clear 503 rather than a crash.
        var png = await alice.Client.PostAsync("/api/messages/images", ImageForm("image/png"), Ct);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, png.StatusCode);
    }

    [Fact]
    public async Task Image_url_from_another_user_is_400()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        var other = await factory.RegisterAsync();

        var response = await alice.SendAsync(bob.Id, null, ImageUrl(other.Id));
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);

        var tooLong = await alice.SendAsync(bob.Id, null, ImageUrl(alice.Id) + new string('a', 2100));
        Assert.Equal(HttpStatusCode.BadRequest, tooLong.StatusCode);
    }

    [Fact]
    public async Task Image_only_message_by_url_is_not_gated()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync(); // no bundle published

        var response = await alice.SendAsync(bob.Id, null, ImageUrl(alice.Id));
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var message = (await response.Content.ReadFromJsonAsync<MessageResponse>(Ct))!;
        Assert.Equal(ImageUrl(alice.Id), message.ImageUrl);
        Assert.Null(message.Text);
    }

    [Fact]
    public async Task Captioned_image_is_gated_like_text()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();

        var noBundle = await alice.SendAsync(bob.Id, V2("AAAAAAAAAAAAAAAAAAAAAA"), ImageUrl(alice.Id));
        Assert.Equal(HttpStatusCode.Conflict, noBundle.StatusCode);

        var fp = await bob.PublishBundleAsync();
        var ok = await alice.SendAsync(bob.Id, V2(fp), ImageUrl(alice.Id));
        Assert.Equal(HttpStatusCode.Created, ok.StatusCode);
    }

    [Theory]
    [InlineData("https://example.com/demo/image/upload/orvyx/messages/{0}/a.png", false)]
    [InlineData("http://res.cloudinary.com/demo/image/upload/orvyx/messages/{0}/a.png", false)]
    [InlineData("https://res.cloudinary.com/demo/image/upload/orvyx/profile-pictures/{0}/a.png", false)]
    [InlineData("https://res.cloudinary.com/demo/image/upload/other/messages/{0}/a.png", false)]
    [InlineData("https://res.cloudinary.com/evil/image/upload/v1/orvyx/messages/{0}/a.png", false)]
    [InlineData("https://res.cloudinary.com/demo/raw/upload/v1/orvyx/messages/{0}/a.png", false)]
    [InlineData("https://res.cloudinary.com/demo/image/upload/v1/orvyx/messages/{0}/../other/a.png", false)]
    [InlineData("https://res.cloudinary.com/demo/image/upload/v1/orvyx/messages/{0}/", false)]
    [InlineData("https://res.cloudinary.com:8443/demo/image/upload/v1/orvyx/messages/{0}/a.png", false)]
    [InlineData("https://user:pw@res.cloudinary.com/demo/image/upload/v1/orvyx/messages/{0}/a.png", false)]
    [InlineData("https://res.cloudinary.com/demo/image/upload/v1/orvyx/messages/{0}/a.png", true)]
    [InlineData("https://res.cloudinary.com/demo/image/upload/orvyx/messages/{0}/a.png", true)]
    [InlineData("https://res.cloudinary.com/demo/image/upload/v1/orvyx/messages/{0}/a.png?x=1", true)]
    [InlineData("https://res.cloudinary.com/demo/image/upload/v1/orvyx/messages/{1}/a.png", true)]
    public void Message_image_urls_must_belong_to_the_sender(string template, bool expected)
    {
        var sender = Guid.NewGuid();
        var url = string.Format(template, sender, sender.ToString().ToUpperInvariant());
        Assert.Equal(expected, Orvyx.Common.MessageImageUrls.BelongsTo(url, "demo", "orvyx", sender));
        Assert.False(Orvyx.Common.MessageImageUrls.BelongsTo(url, "demo", "orvyx", Guid.NewGuid()));
        Assert.False(Orvyx.Common.MessageImageUrls.BelongsTo(url, " ", "orvyx", sender));
    }

    [Fact]
    public async Task Whitespace_image_url_without_text_is_400_and_stores_nothing()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();

        var response = await alice.SendAsync(bob.Id, null, "   ");
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);

        var history = await alice.Client.GetFromJsonAsync<PagedResponse<MessageResponse>>($"/api/messages/{bob.Id}", Ct);
        Assert.Empty(history!.Items);
    }

    [Fact]
    public async Task Conversation_history_is_paged_newest_first()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        var bobFp = await bob.PublishBundleAsync();
        var aliceFp = await alice.PublishBundleAsync();
        var sent = new List<Guid>();
        for (var i = 0; i < 5; i++)
        {
            var response = await (i % 2 == 0
                ? alice.SendTextAsync(bob.Id, V2(bobFp, $"m{i}"))
                : bob.SendTextAsync(alice.Id, V2(aliceFp, $"m{i}")));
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
        var bobFp = await bob.PublishBundleAsync();
        var aliceFp = await alice.PublishBundleAsync();

        await alice.SendTextAsync(bob.Id, V2(bobFp));
        await carol.SendTextAsync(alice.Id, V2(aliceFp));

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
        var fp = await bob.PublishBundleAsync();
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

        await alice.SendTextAsync(bob.Id, V2(fp, "rest"));
        var viaHub = await aliceHub.InvokeAsync<MessageResponse>("SendMessage", bob.Id, V2(fp, "hub"), null, Ct);

        await twoMessages.Task.WaitAsync(TimeSpan.FromSeconds(15), Ct);
        Assert.Equal([V2(fp, "rest"), V2(fp, "hub")], received.Select(m => m.Text));
        Assert.Equal(viaHub.Id, received[1].Id);
    }

    [Fact]
    public async Task Hub_errors_are_reported_without_internal_details()
    {
        var alice = await factory.RegisterAsync();
        await using var hub = await factory.ConnectHubAsync(alice);

        var error = await Assert.ThrowsAsync<HubException>(() =>
            hub.InvokeAsync<MessageResponse>("SendMessage", Guid.NewGuid(), V2("AAAAAAAAAAAAAAAAAAAAAA"), null, Ct));

        Assert.Contains("Recipient not found.", error.Message);
    }

    [Fact]
    public async Task Presence_is_shared_only_with_chat_partners()
    {
        var alice = await factory.RegisterAsync();
        var bob = await factory.RegisterAsync();
        var stranger = await factory.RegisterAsync();
        var bobFp = await bob.PublishBundleAsync();
        await alice.SendTextAsync(bob.Id, V2(bobFp));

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

    private static string ImageUrl(Guid senderId) =>
        $"https://res.cloudinary.com/demo/image/upload/v1/orvyx/messages/{senderId}/abc.png";

    private static MultipartFormDataContent ImageForm(string contentType)
    {
        var file = new ByteArrayContent([0x89, 0x50, 0x4E, 0x47, 1, 2, 3, 4]);
        file.Headers.ContentType = new MediaTypeHeaderValue(contentType);
        return new MultipartFormDataContent { { file, "image", "picture.png" } };
    }
}
