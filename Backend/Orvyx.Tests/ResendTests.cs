using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Orvyx.Data;
using Orvyx.Models.DTOs;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using static Orvyx.Tests.TestApi;

namespace Orvyx.Tests;

public sealed class ResendTests(OrvyxFactory factory)
{
    private const string Route = "/api/messages/resend-requests";

    private async Task<(TestUser Sender, TestUser Receiver)> PairAsync()
    {
        var sender = await factory.RegisterAsync();
        var receiver = await factory.RegisterAsync();
        await sender.PublishBundleAsync();
        return (sender, receiver);
    }

    private static async Task<Guid> SendAsync(TestUser from, TestUser to)
    {
        var fp = await to.PublishBundleAsync();
        var response = await from.SendTextAsync(to.Id, V2(fp));
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<MessageResponse>(Ct))!.Id;
    }

    private static Task<HttpResponseMessage> Request(TestUser user, params Guid[] ids) =>
        user.Client.PostAsJsonAsync(Route, new { messageIds = ids }, Ct);

    private static Task<ResendRequestsResponse> List(TestUser user) =>
        user.Client.GetFromJsonAsync<ResendRequestsResponse>(Route, Ct)!;

    [Fact]
    public async Task Receiver_can_request_and_sender_sees_it()
    {
        var (sender, receiver) = await PairAsync();
        var id = await SendAsync(sender, receiver);

        Assert.Equal(HttpStatusCode.NoContent, (await Request(receiver, id)).StatusCode);
        // Existing ids are ignored.
        Assert.Equal(HttpStatusCode.NoContent, (await Request(receiver, id)).StatusCode);

        var seen = await List(sender);
        var request = Assert.Single(seen.ToFulfil);
        Assert.Equal(id, request.MessageId);
        Assert.Equal(receiver.Id, request.RequesterId);
        Assert.Empty((await List(receiver)).ToFulfil);
    }

    [Fact]
    public async Task Cannot_request_a_message_you_did_not_receive()
    {
        var (sender, receiver) = await PairAsync();
        var id = await SendAsync(sender, receiver);
        var other = await factory.RegisterAsync();

        Assert.Equal(HttpStatusCode.BadRequest, (await Request(sender, id)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await Request(other, id)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await Request(receiver, id, Guid.NewGuid())).StatusCode);
        Assert.Empty((await List(sender)).ToFulfil);
    }

    [Fact]
    public async Task Sender_marks_unavailable_and_requester_sees_it()
    {
        var (sender, receiver) = await PairAsync();
        var id = await SendAsync(sender, receiver);
        await Request(receiver, id);

        Assert.Equal(HttpStatusCode.NotFound,
            (await receiver.Client.PostAsync($"{Route}/{id}/unavailable", null, Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent,
            (await sender.Client.PostAsync($"{Route}/{id}/unavailable", null, Ct)).StatusCode);

        Assert.Empty((await List(sender)).ToFulfil);
        Assert.Equal([id], (await List(receiver)).Unavailable);
    }

    [Fact]
    public async Task Requests_older_than_30_days_show_as_unavailable()
    {
        var (sender, receiver) = await PairAsync();
        var id = await SendAsync(sender, receiver);
        await Request(receiver, id);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            await db.Database.ExecuteSqlAsync(
                $"UPDATE orvyx.resend_requests SET created_at = now() - interval '31 days' WHERE message_id = {id}", Ct);
        }

        Assert.Empty((await List(sender)).ToFulfil);
        Assert.Equal([id], (await List(receiver)).Unavailable);
    }

    [Fact]
    public async Task More_than_500_open_requests_is_409()
    {
        var (sender, receiver) = await PairAsync();
        var fp = await receiver.PublishBundleAsync();
        var ids = new List<Guid>();
        for (var i = 0; i < 501; i++)
            ids.Add(await InsertMessageAsync(sender.Id, receiver.Id, V2(fp)));

        Assert.Equal(HttpStatusCode.NoContent, (await Request(receiver, ids.Take(100).ToArray())).StatusCode);
        foreach (var batch in ids.Skip(100).Take(400).Chunk(100))
            Assert.Equal(HttpStatusCode.NoContent, (await Request(receiver, batch)).StatusCode);

        var response = await Request(receiver, ids[500]);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>(Ct);
        Assert.Equal("too-many-resend-requests", problem.GetProperty("type").GetString());

        // Re-sending an id that is already requested adds nothing new.
        Assert.Equal(HttpStatusCode.NoContent, (await Request(receiver, ids[0])).StatusCode);
    }

    [Fact]
    public async Task Strangers_cannot_delete()
    {
        var (sender, receiver) = await PairAsync();
        var id = await SendAsync(sender, receiver);
        await Request(receiver, id);
        var stranger = await factory.RegisterAsync();

        Assert.Equal(HttpStatusCode.NotFound, (await stranger.Client.DeleteAsync($"{Route}/{id}", Ct)).StatusCode);
        Assert.Single((await List(sender)).ToFulfil);

        Assert.Equal(HttpStatusCode.NoContent, (await sender.Client.DeleteAsync($"{Route}/{id}", Ct)).StatusCode);
        Assert.Empty((await List(sender)).ToFulfil);
        Assert.Equal(HttpStatusCode.NotFound, (await receiver.Client.DeleteAsync($"{Route}/{id}", Ct)).StatusCode);
    }

    [Fact]
    public async Task Request_pushes_ResendRequested_to_sender()
    {
        var (sender, receiver) = await PairAsync();
        var id = await SendAsync(sender, receiver);

        await using var hub = await factory.ConnectHubAsync(sender);
        var pushed = new TaskCompletionSource<bool>();
        hub.On("ResendRequested", () => pushed.TrySetResult(true));

        await Request(receiver, id);

        Assert.True(await pushed.Task.WithTimeout());
    }

    [Fact]
    public async Task Resend_requests_route_is_not_taken_by_the_message_routes()
    {
        var user = await factory.RegisterAsync();
        var response = await user.Client.GetAsync(Route, Ct);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<ResendRequestsResponse>(Ct);
        Assert.Empty(body!.ToFulfil);
        Assert.Empty(body.Unavailable);
    }

    [Fact]
    public async Task Resend_requests_are_not_counted_against_the_global_rate_limit()
    {
        var user = await factory.RegisterAsync();
        using var limited = factory.WithWebHostBuilder(b => b.ConfigureAppConfiguration(c => c.AddInMemoryCollection(new Dictionary<string, string?> { ["RateLimiting:GlobalPermitLimit"] = "3" })));
        using var client = limited.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", user.AccessToken);

        for (var i = 0; i < 10; i++)
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync(Route, Ct)).StatusCode);

        // The shared budget is still intact: three ordinary calls pass, the fourth is limited.
        for (var i = 0; i < 3; i++)
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/conversations", Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await client.GetAsync("/api/conversations", Ct)).StatusCode);
    }

    private async Task<Guid> InsertMessageAsync(Guid senderId, Guid receiverId, string text)
    {
        var id = Guid.CreateVersion7();
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await db.Database.ExecuteSqlAsync(
            $"INSERT INTO orvyx.messages (id, sender_id, receiver_id, text, created_at) VALUES ({id}, {senderId}, {receiverId}, {text}, now())", Ct);
        return id;
    }
}
