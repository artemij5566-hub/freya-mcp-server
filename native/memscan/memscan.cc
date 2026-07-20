#include <napi.h>
#include <windows.h>
#include <vector>
#include <string>
#include <algorithm>

static bool Readable(DWORD p){p&=0xff;return p==PAGE_READONLY||p==PAGE_READWRITE||p==PAGE_WRITECOPY||p==PAGE_EXECUTE_READ||p==PAGE_EXECUTE_READWRITE||p==PAGE_EXECUTE_WRITECOPY;}
Napi::Value Scan(const Napi::CallbackInfo& info){
 Napi::Env env=info.Env();if(info.Length()<3||!info[0].IsNumber()||!info[1].IsBuffer()||!info[2].IsString())throw Napi::TypeError::New(env,"scan(pid,pattern,mask,maxResults)");
 int64_t pid=info[0].As<Napi::Number>().Int64Value();auto pb=info[1].As<Napi::Buffer<uint8_t>>();std::string mask=info[2].As<Napi::String>().Utf8Value();int max=info.Length()>3?info[3].As<Napi::Number>().Int32Value():1000;if(pid<=0||pb.Length()==0||mask.size()!=pb.Length()||max<=0)throw Napi::Error::New(env,"invalid scan arguments");
 HANDLE h=OpenProcess(PROCESS_VM_READ|PROCESS_QUERY_INFORMATION,FALSE,(DWORD)pid);if(!h)throw Napi::Error::New(env,"OpenProcess failed GLE="+std::to_string(GetLastError()));
 SYSTEM_INFO si;GetNativeSystemInfo(&si);uintptr_t addr=(uintptr_t)si.lpMinimumApplicationAddress,maxAddr=(uintptr_t)si.lpMaximumApplicationAddress;const SIZE_T CHUNK=8*1024*1024,plen=pb.Length(),overlap=plen>1?plen-1:0;std::vector<uint8_t> buf(CHUNK+overlap);std::vector<std::string> out;MEMORY_BASIC_INFORMATION mbi{};
 while(addr<maxAddr&&out.size()<(size_t)max){SIZE_T q=VirtualQueryEx(h,(LPCVOID)addr,&mbi,sizeof(mbi));if(!q)break;uintptr_t base=(uintptr_t)mbi.BaseAddress;SIZE_T region=mbi.RegionSize;if(!region||base+region<=addr)break;if(mbi.State==MEM_COMMIT&&!(mbi.Protect&PAGE_GUARD)&&Readable(mbi.Protect)){
   SIZE_T pos=0,carry=0;while(pos<region&&out.size()<(size_t)max){SIZE_T want=std::min(CHUNK,region-pos),got=0;if(ReadProcessMemory(h,(LPCVOID)(base+pos),buf.data()+carry,want,&got)&&got){SIZE_T total=carry+got;if(total>=plen){for(SIZE_T i=0;i+plen<=total&&out.size()<(size_t)max;i++){bool ok=true;for(SIZE_T j=0;j<plen;j++)if(mask[j]=='x'&&buf[i+j]!=pb[j]){ok=false;break;}if(ok){uintptr_t hit=base+pos-carry+i;out.push_back(std::to_string((unsigned long long)hit));}}}carry=std::min(overlap,total);if(carry)memmove(buf.data(),buf.data()+total-carry,carry);}else carry=0;pos+=want;}
  }addr=base+region;
 }
 CloseHandle(h);Napi::Array a=Napi::Array::New(env,out.size());for(size_t i=0;i<out.size();i++)a.Set((uint32_t)i,Napi::String::New(env,out[i]));return a;
}
Napi::Value Read(const Napi::CallbackInfo& info){Napi::Env env=info.Env();if(info.Length()<3)throw Napi::TypeError::New(env,"read(pid,address,size)");int64_t pid=info[0].As<Napi::Number>().Int64Value();std::string as=info[1].As<Napi::String>().Utf8Value();int32_t size=info[2].As<Napi::Number>().Int32Value();if(pid<=0||size<=0||size>64*1024*1024)throw Napi::Error::New(env,"invalid read arguments");uintptr_t address=(uintptr_t)_strtoui64(as.c_str(),nullptr,as.rfind("0x",0)==0?16:10);HANDLE h=OpenProcess(PROCESS_VM_READ|PROCESS_QUERY_INFORMATION,FALSE,(DWORD)pid);if(!h)throw Napi::Error::New(env,"OpenProcess failed GLE="+std::to_string(GetLastError()));std::vector<uint8_t>b(size);SIZE_T got=0;BOOL ok=ReadProcessMemory(h,(LPCVOID)address,b.data(),size,&got);DWORD gle=GetLastError();CloseHandle(h);if(!ok){if(gle==ERROR_PARTIAL_COPY&&got)return Napi::Buffer<uint8_t>::Copy(env,b.data(),got);return env.Null();}return Napi::Buffer<uint8_t>::Copy(env,b.data(),got);}
Napi::Object Init(Napi::Env env,Napi::Object exports){exports.Set("scan",Napi::Function::New(env,Scan));exports.Set("read",Napi::Function::New(env,Read));return exports;}
NODE_API_MODULE(NODE_GYP_MODULE_NAME,Init)
